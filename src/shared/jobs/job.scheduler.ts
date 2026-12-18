import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { JobLeaseStore, type LeaseAcquisition } from "@shared/jobs/job-lease.store.js";
import type { JobDefinition, JobRunStatus } from "@shared/jobs/job.types.js";
import { logger } from "@utils/logger.js";

const default_poll_ms = 10_000;
const default_lease_ms = 60_000;
const default_max_attempts = 3;
const default_retry_base_ms = 1_000;
const max_retry_delay_ms = 60_000;

export interface JobSchedulerOptions {
    readonly pollMs?: number;
    readonly owner?: string;
}

export class JobScheduler {
    private readonly jobs = new Map<string, JobDefinition>();
    private readonly timers = new Map<string, NodeJS.Timeout>();
    private readonly active = new Map<string, Promise<void>>();
    private readonly owner: string;
    private readonly pollMs: number;
    private stopping = new AbortController();
    private started = false;

    constructor(
        private readonly leases = new JobLeaseStore(),
        options: JobSchedulerOptions = {},
    ) {
        this.owner = options.owner ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
        this.pollMs = options.pollMs ?? default_poll_ms;
    }

    public register(job: JobDefinition): void {
        if (this.started) throw new Error("cannot register a job after the scheduler started");
        if (this.jobs.has(job.name)) throw new Error(`job "${job.name}" is already registered`);
        this.jobs.set(job.name, job);
    }

    /**
     * Whether `start()` has run and `stop()` has not. Readiness uses this as
     * the scheduler signal; lease ownership/history is intentionally not
     * exposed (it is operational detail, and no approved readiness
     * semantics attach to a single lease loss).
     */
    public isStarted(): boolean {
        return this.started;
    }

    /** Number of registered jobs (enabled or not). Names are not exposed. */
    public registeredCount(): number {
        return this.jobs.size;
    }

    /** Whether a named job is registered (health probes only; no job list is exposed). */
    public hasJob(name: string): boolean {
        return this.jobs.has(name);
    }

    public start(): void {
        if (this.started) return;
        this.started = true;
        this.stopping = new AbortController();

        let scheduled = 0;
        let disabled = 0;
        for (const job of this.jobs.values()) {
            if (job.isEnabled && !job.isEnabled()) {
                disabled += 1;
                logger.info({ job: job.name }, "job disabled");
                continue;
            }
            const pollMs = Math.min(this.pollMs, job.intervalMs);
            this.tick(job);
            const timer = setInterval(() => this.tick(job), pollMs);
            timer.unref();
            this.timers.set(job.name, timer);
            scheduled += 1;
            logger.info({ job: job.name, intervalMs: job.intervalMs }, "job scheduled");
        }

        logger.info(
            { registered: this.jobs.size, scheduled, disabled, pollMs: this.pollMs },
            "job scheduler started",
        );
    }

    public async stop(): Promise<void> {
        if (!this.started) return;
        this.started = false;
        const startedAt = Date.now();
        const inFlight = this.active.size;
        this.stopping.abort();
        for (const timer of this.timers.values()) clearInterval(timer);
        this.timers.clear();
        logger.info({ inFlight }, "job scheduler stopping");
        await Promise.allSettled([...this.active.values()]);
        logger.info({ inFlight, waitedMs: Date.now() - startedAt }, "job scheduler stopped");
    }

    private tick(job: JobDefinition): void {
        if (this.active.has(job.name) || this.stopping.signal.aborted) return;

        const run = this.execute(job)
            .catch((err: unknown) => {
                logger.error({ err, job: job.name }, "job scheduling failed");
            })
            .finally(() => {
                this.active.delete(job.name);
            });
        this.active.set(job.name, run);
    }

    private async execute(job: JobDefinition): Promise<void> {
        const metrics = MetricsRegistry.get();
        const leaseMs = job.leaseMs ?? default_lease_ms;

        let acquisition: LeaseAcquisition;
        try {
            acquisition = await this.leases.tryAcquire(job.name, this.owner, leaseMs);
        } catch (err) {
            metrics.jobLeaseFailuresTotal.inc({ job: job.name, operation: "acquire" });
            throw err;
        }
        if (!acquisition.acquired) {
            // Expected on every non-leader instance: the tick is a no-op.
            metrics.jobLeaseFailuresTotal.inc({ job: job.name, operation: "acquire" });
            logger.debug({ job: job.name }, "job lease held by another owner; skipping tick");
            return;
        }
        if (acquisition.recovered) {
            metrics.jobLeaseRecoveredTotal.inc({ job: job.name });
            logger.warn({ job: job.name }, "recovered expired job lease from previous owner");
        }

        const startedAt = new Date();
        const runAbort = new AbortController();
        const abortRun = (): void => runAbort.abort();
        this.stopping.signal.addEventListener("abort", abortRun, { once: true });

        const heartbeat = setInterval(() => {
            void this.leases
                .renew(job.name, this.owner, leaseMs)
                .then((renewed) => {
                    if (renewed) return;
                    MetricsRegistry.get().jobLeaseLostTotal.inc({ job: job.name });
                    logger.error({ job: job.name }, "job lease lost; aborting run");
                    runAbort.abort();
                })
                .catch((err: unknown) => {
                    // Renewal *threw* (DB/driver problem) — distinct from a
                    // renew that returned false (lease taken over), so the two
                    // signals never double-count.
                    MetricsRegistry.get().jobLeaseFailuresTotal.inc({
                        job: job.name,
                        operation: "renew",
                    });
                    logger.warn({ err, job: job.name }, "job lease renewal failed");
                });
        }, leaseMs / 3);

        let status: JobRunStatus = "success";
        let error: string | undefined;
        try {
            await this.runWithRetries(job, runAbort.signal);
        } catch (err) {
            status = "failure";
            // Unexpected termination is a bounded, non-sensitive description:
            // shutdown aborts and lease-loss aborts are distinguishable, and a
            // job's own error text is never persisted verbatim here (it is
            // logged with the error object for diagnosis).
            if (this.stopping.signal.aborted) {
                error = "aborted: scheduler shutdown";
                logger.warn({ job: job.name }, "job run aborted by shutdown");
            } else if (runAbort.signal.aborted) {
                error = "aborted: lease lost";
                logger.error({ job: job.name }, "job run aborted after lease loss");
            } else {
                error = err instanceof Error ? err.message : String(err);
                logger.error({ err, job: job.name }, "job failed");
            }
        } finally {
            clearInterval(heartbeat);
            this.stopping.signal.removeEventListener("abort", abortRun);
        }

        const finishedAt = new Date();
        this.record(job.name, status, finishedAt.getTime() - startedAt.getTime());

        let released: boolean;
        try {
            released = await this.leases.release(job.name, this.owner, job.intervalMs, {
                status,
                startedAt,
                finishedAt,
                ...(error !== undefined && { error }),
            });
        } catch (err) {
            metrics.jobLeaseFailuresTotal.inc({ job: job.name, operation: "release" });
            throw err;
        }
        if (!released) {
            metrics.jobLeaseLostTotal.inc({ job: job.name });
            logger.warn({ job: job.name }, "job lease was lost before release");
        }
    }

    private async runWithRetries(job: JobDefinition, signal: AbortSignal): Promise<void> {
        const maxAttempts = job.maxAttempts ?? default_max_attempts;
        const baseDelay = job.retryBaseDelayMs ?? default_retry_base_ms;

        for (let attempt = 1; ; attempt += 1) {
            try {
                await job.run({ signal, attempt });
                return;
            } catch (err) {
                if (attempt >= maxAttempts || signal.aborted) throw err;
                const delay = Math.min(baseDelay * 2 ** (attempt - 1), max_retry_delay_ms);
                MetricsRegistry.get().jobRetriesTotal.inc({ job: job.name });
                logger.warn({ err, job: job.name, attempt, delay }, "job attempt failed; retrying");
                try {
                    await sleep(delay * (0.5 + Math.random() / 2), undefined, { signal });
                } catch {
                    throw err;
                }
            }
        }
    }

    private record(name: string, status: JobRunStatus, durationMs: number): void {
        const metrics = MetricsRegistry.get();
        metrics.jobRunsTotal.inc({ job: name, status });
        metrics.jobDuration.observe({ job: name }, durationMs / 1_000);
        if (status === "success") metrics.jobLastSuccess.set({ job: name }, Date.now() / 1_000);
    }
}

export const jobScheduler = new JobScheduler();
