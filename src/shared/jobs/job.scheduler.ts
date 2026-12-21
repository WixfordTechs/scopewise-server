import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { JobLeaseStore, type LeaseAcquisition } from "@shared/jobs/job-lease.store.js";
import type { JobDefinition, JobRunStatus } from "@shared/jobs/job.types.js";
import { logger } from "@utils/logger.js";

const default_poll_ms = 10_000;
const default_lease_ms = 60_000;
const default_job_timeout_ms = 15 * 60_000;
const default_shutdown_timeout_ms = 30_000;
const default_max_attempts = 3;
const default_retry_base_ms = 1_000;
const max_retry_delay_ms = 60_000;

type AbortCause = "shutdown" | "lease_lost" | "lease_renewal_failed" | "timeout";

export interface JobSchedulerOptions {
    readonly pollMs?: number;
    readonly owner?: string;
    /** Default maximum time for one job tick when a job does not set `timeoutMs` (default 15 min). */
    readonly defaultJobTimeoutMs?: number;
    /** Maximum time `stop()` waits for in-flight ticks before returning (default 30s). */
    readonly shutdownTimeoutMs?: number;
}

const positiveMs = (value: number | undefined, fallback: number): number =>
    value !== undefined && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;

export class JobScheduler {
    private readonly jobs = new Map<string, JobDefinition>();
    private readonly timers = new Map<string, NodeJS.Timeout>();
    private readonly active = new Map<string, Promise<void>>();
    private readonly owner: string;
    private readonly pollMs: number;
    private readonly defaultJobTimeoutMs: number;
    private readonly shutdownTimeoutMs: number;
    private stopping = new AbortController();
    private started = false;

    constructor(
        private readonly leases = new JobLeaseStore(),
        options: JobSchedulerOptions = {},
    ) {
        this.owner = options.owner ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
        this.pollMs = options.pollMs ?? default_poll_ms;
        this.defaultJobTimeoutMs = positiveMs(options.defaultJobTimeoutMs, default_job_timeout_ms);
        this.shutdownTimeoutMs = positiveMs(options.shutdownTimeoutMs, default_shutdown_timeout_ms);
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
        const metrics = MetricsRegistry.get();
        this.stopping.abort();
        for (const timer of this.timers.values()) clearInterval(timer);
        this.timers.clear();
        logger.info({ inFlight }, "job scheduler stopping");

        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), this.shutdownTimeoutMs);
            timer.unref?.();
        });
        let outcome: "settled" | "timeout";
        try {
            outcome = await Promise.race([
                Promise.allSettled([...this.active.values()]).then(() => "settled" as const),
                timeout,
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
        const waitedMs = Date.now() - startedAt;
        if (outcome === "timeout") {
            metrics.jobSchedulerShutdownsTotal.inc({ outcome: "timed_out" });
            logger.warn(
                { inFlight, waitedMs, timeoutMs: this.shutdownTimeoutMs },
                "job scheduler shutdown timed out with jobs still settling",
            );
        } else {
            metrics.jobSchedulerShutdownsTotal.inc({ outcome: "clean" });
        }
        logger.info({ inFlight, waitedMs }, "job scheduler stopped");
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
        if (this.stopping.signal.aborted) return;

        const leaseMs = job.leaseMs ?? default_lease_ms;
        const timeoutMs = positiveMs(job.timeoutMs, this.defaultJobTimeoutMs);

        let acquisition: LeaseAcquisition;
        try {
            acquisition = await this.leases.tryAcquire(job.name, this.owner, leaseMs);
        } catch (err) {
            metrics.jobLeaseFailuresTotal.inc({ job: job.name, operation: "acquire" });
            metrics.jobLeaseAcquisitionsTotal.inc({ job: job.name, outcome: "error" });
            throw err;
        }
        if (!acquisition.acquired) {
            // Expected on every non-leader instance: the tick is a no-op.
            metrics.jobLeaseFailuresTotal.inc({ job: job.name, operation: "acquire" });
            metrics.jobLeaseAcquisitionsTotal.inc({ job: job.name, outcome: "contended" });
            logger.debug({ job: job.name }, "job lease held by another owner; skipping tick");
            return;
        }
        if (acquisition.recovered) {
            metrics.jobLeaseRecoveredTotal.inc({ job: job.name });
            metrics.jobLeaseAcquisitionsTotal.inc({ job: job.name, outcome: "recovered" });
            logger.warn({ job: job.name }, "recovered expired job lease from previous owner");
        } else {
            metrics.jobLeaseAcquisitionsTotal.inc({ job: job.name, outcome: "acquired" });
        }

        const startedAt = new Date();
        // Shutdown can begin while lease acquisition was in flight; never start a run after that.
        if (this.stopping.signal.aborted) {
            await this.releaseAbandoned(job, startedAt, "aborted: scheduler shutdown");
            return;
        }

        const runAbort = new AbortController();
        let abortCause: AbortCause | undefined;
        const abortRun = (cause: AbortCause): void => {
            abortCause ??= cause;
            runAbort.abort();
        };
        const onStop = (): void => abortRun("shutdown");
        if (this.stopping.signal.aborted) onStop();
        else this.stopping.signal.addEventListener("abort", onStop, { once: true });

        metrics.jobActive.inc();
        let renewInFlight = false;
        const heartbeat = setInterval(
            () => {
                if (renewInFlight) return;
                renewInFlight = true;
                void this.leases
                    .renew(job.name, this.owner, leaseMs)
                    .then((renewed) => {
                        renewInFlight = false;
                        if (renewed) {
                            metrics.jobLeaseRenewalsTotal.inc({
                                job: job.name,
                                outcome: "success",
                            });
                            return;
                        }
                        metrics.jobLeaseRenewalsTotal.inc({ job: job.name, outcome: "lost" });
                        metrics.jobLeaseLostTotal.inc({ job: job.name });
                        logger.error({ job: job.name }, "job lease lost; aborting run");
                        abortRun("lease_lost");
                    })
                    .catch((err: unknown) => {
                        // Renewal *threw* (DB/driver problem): unsafe to continue because we cannot prove
                        // ownership, so abort the run and do not also count it as a lost-lease takeover.
                        renewInFlight = false;
                        metrics.jobLeaseRenewalsTotal.inc({ job: job.name, outcome: "failure" });
                        metrics.jobLeaseFailuresTotal.inc({
                            job: job.name,
                            operation: "renew",
                        });
                        logger.warn(
                            { err, job: job.name },
                            "job lease renewal failed; aborting run",
                        );
                        abortRun("lease_renewal_failed");
                    });
            },
            Math.max(1, Math.floor(leaseMs / 3)),
        );
        heartbeat.unref?.();

        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        if (timeoutMs > 0) {
            timeoutTimer = setTimeout(() => {
                abortRun("timeout");
            }, timeoutMs);
            timeoutTimer.unref?.();
        }

        let status: JobRunStatus = "success";
        let error: string | undefined;
        try {
            await this.runWithAbort(job, runAbort.signal);
        } catch (err) {
            status = "failure";
            if (this.stopping.signal.aborted) {
                error = "aborted: scheduler shutdown";
                metrics.jobAbortsTotal.inc({ job: job.name, reason: "shutdown" });
                logger.warn({ job: job.name }, "job run aborted by shutdown");
            } else if (abortCause === "timeout") {
                error = `timed out after ${timeoutMs}ms`;
                metrics.jobAbortsTotal.inc({ job: job.name, reason: "timeout" });
                metrics.jobTimeoutsTotal.inc({ job: job.name });
                logger.error({ job: job.name, timeoutMs }, "job run timed out");
            } else if (abortCause === "lease_renewal_failed") {
                error = "aborted: lease renewal failed";
                metrics.jobAbortsTotal.inc({ job: job.name, reason: "lease_renewal_failed" });
                logger.error({ job: job.name }, "job run aborted after lease renewal failure");
            } else if (runAbort.signal.aborted || abortCause === "lease_lost") {
                error = "aborted: lease lost";
                metrics.jobAbortsTotal.inc({ job: job.name, reason: "lease_lost" });
                logger.error({ job: job.name }, "job run aborted after lease loss");
            } else {
                // Bounded, non-sensitive description: a job's own error text is never persisted verbatim here.
                error = err instanceof Error ? err.message : String(err);
                logger.error({ err, job: job.name }, "job failed");
            }
        } finally {
            if (timeoutTimer) clearTimeout(timeoutTimer);
            clearInterval(heartbeat);
            this.stopping.signal.removeEventListener("abort", onStop);
            metrics.jobActive.dec();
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

    private async releaseAbandoned(
        job: JobDefinition,
        startedAt: Date,
        error: string,
    ): Promise<void> {
        const metrics = MetricsRegistry.get();
        try {
            const released = await this.leases.release(job.name, this.owner, job.intervalMs, {
                status: "failure",
                startedAt,
                finishedAt: new Date(),
                error,
            });
            if (!released) {
                metrics.jobLeaseLostTotal.inc({ job: job.name });
                logger.warn({ job: job.name }, "job lease was lost before abandoned release");
            }
        } catch (err) {
            metrics.jobLeaseFailuresTotal.inc({ job: job.name, operation: "release" });
            logger.error({ err, job: job.name }, "abandoned job lease release failed");
        }
    }

    /**
     * Runs the retry loop while racing it against the run abort signal. If a job ignores the signal,
     * timeout/shutdown/lease-loss still ends this tick so it cannot block shutdown or other jobs forever.
     */
    private async runWithAbort(job: JobDefinition, signal: AbortSignal): Promise<void> {
        const work = this.runWithRetries(job, signal);
        // The underlying promise may settle after we stopped waiting (e.g. a hung handler); keep any late
        // rejection handled so it cannot become an unhandled rejection.
        void work.catch(() => undefined);
        let onAbort: (() => void) | undefined;
        const abort = new Promise<never>((_, reject) => {
            onAbort = () => reject(new Error("aborted"));
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
            await Promise.race([work, abort]);
        } finally {
            if (onAbort) signal.removeEventListener("abort", onAbort);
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
