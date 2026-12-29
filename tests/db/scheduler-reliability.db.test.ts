import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { JobLeaseModel } from "@shared/jobs/job-lease.model.js";
import { JobLeaseStore } from "@shared/jobs/job-lease.store.js";
import { JobScheduler } from "@shared/jobs/job.scheduler.js";
import type { JobDefinition } from "@shared/jobs/job.types.js";
import { logger } from "@utils/logger.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Failure-injection and lifecycle checks for the shared background-job scheduler.
 * Complements `job-scheduler.db.test.ts`, `recovery-lease-safety.db.test.ts`,
 * `observability-lease.db.test.ts` and `recovery-scheduler-shutdown.db.test.ts`.
 */

let cleanup: () => Promise<void>;
const schedulers: JobScheduler[] = [];

beforeAll(async () => {
    cleanup = await connectIsolatedDb("scheduler-reliability");
    await JobLeaseModel.init();
});

afterEach(async () => {
    await Promise.all(schedulers.splice(0).map((s) => s.stop()));
    await JobLeaseModel.deleteMany({});
    vi.restoreAllMocks();
});

afterAll(async () => {
    await cleanup();
});

const newScheduler = (
    store: JobLeaseStore = new JobLeaseStore(),
    options: ConstructorParameters<typeof JobScheduler>[1] = {},
): JobScheduler => {
    const scheduler = new JobScheduler(store, { pollMs: 20, ...options });
    schedulers.push(scheduler);
    return scheduler;
};

const waitFor = async (check: () => boolean | Promise<boolean>, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
        if (Date.now() > deadline) throw new Error("waitFor timed out");
        await new Promise((resolve) => setTimeout(resolve, 15));
    }
};

const metricValue = async (name: string, labels: Record<string, string> = {}): Promise<number> => {
    const text = await MetricsRegistry.get().render();
    for (const line of text.split("\n")) {
        if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) continue;
        if (Object.entries(labels).every(([key, value]) => line.includes(`${key}="${value}"`))) {
            return Number(line.trim().split(/\s+/).pop());
        }
    }
    return 0;
};

const baseJob = (
    overrides: Partial<JobDefinition> & Pick<JobDefinition, "name" | "run">,
): JobDefinition => ({
    intervalMs: 60_000,
    retryBaseDelayMs: 5,
    ...overrides,
});

describe("job scheduler reliability", () => {
    it("never revives an expired lease on renew and fences a stale owner", async () => {
        const store = new JobLeaseStore();
        expect(await store.acquire("expired-renew", "owner-a", 30)).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 60));

        // Expiry passed: the old owner cannot renew it back into existence.
        expect(await store.renew("expired-renew", "owner-a", 10_000)).toBe(false);
        // Another owner can recover it; the old owner remains fenced from renew/release.
        expect(await store.acquire("expired-renew", "owner-b", 10_000)).toBe(true);
        expect(await store.renew("expired-renew", "owner-a", 10_000)).toBe(false);
        expect(
            await store.release("expired-renew", "owner-a", 1_000, {
                status: "success",
                startedAt: new Date(),
                finishedAt: new Date(),
            }),
        ).toBe(false);
        expect((await JobLeaseModel.findById("expired-renew").exec())?.owner).toBe("owner-b");
    });

    it("aborts the run and records a bounded renewal-failure reason when lease renewal throws", async () => {
        const store = new JobLeaseStore();
        let renewCalls = 0;
        vi.spyOn(store, "renew").mockImplementation(async (name, owner, leaseMs) => {
            renewCalls += 1;
            if (renewCalls === 1) throw new Error("mongo primary unavailable");
            return JobLeaseStore.prototype.renew.call(store, name, owner, leaseMs);
        });

        let aborted = false;
        let started = false;
        const scheduler = newScheduler(store);
        scheduler.register(
            baseJob({
                name: "renew-failure-aborts",
                leaseMs: 300,
                run: ({ signal }) =>
                    new Promise<void>((_resolve, reject) => {
                        started = true;
                        signal.addEventListener(
                            "abort",
                            () => {
                                aborted = true;
                                reject(new Error("interrupted"));
                            },
                            { once: true },
                        );
                    }),
            }),
        );
        const renewFailuresBefore = await metricValue("job_lease_failures_total", {
            job: "renew-failure-aborts",
            operation: "renew",
        });
        const renewalsBefore = await metricValue("job_lease_renewals_total", {
            job: "renew-failure-aborts",
            outcome: "failure",
        });
        const abortsBefore = await metricValue("job_aborts_total", {
            job: "renew-failure-aborts",
            reason: "lease_renewal_failed",
        });
        const lostBefore = await metricValue("job_lease_lost_total", {
            job: "renew-failure-aborts",
        });

        scheduler.start();
        await waitFor(() => started);
        await waitFor(() => aborted);
        await waitFor(async () => {
            const doc = await JobLeaseModel.findById("renew-failure-aborts").exec();
            return doc?.owner === null && doc?.lastStatus === "failure";
        });

        const lease = await JobLeaseModel.findById("renew-failure-aborts").exec();
        expect(lease?.lastError).toBe("aborted: lease renewal failed");
        expect(
            (await metricValue("job_lease_failures_total", {
                job: "renew-failure-aborts",
                operation: "renew",
            })) - renewFailuresBefore,
        ).toBe(1);
        expect(
            (await metricValue("job_lease_renewals_total", {
                job: "renew-failure-aborts",
                outcome: "failure",
            })) - renewalsBefore,
        ).toBe(1);
        expect(
            (await metricValue("job_aborts_total", {
                job: "renew-failure-aborts",
                reason: "lease_renewal_failed",
            })) - abortsBefore,
        ).toBe(1);
        // A renewal error is not a lost-lease takeover.
        expect(
            (await metricValue("job_lease_lost_total", { job: "renew-failure-aborts" })) -
                lostBefore,
        ).toBe(0);
        expect(await metricValue("job_active")).toBe(0);
        await scheduler.stop();
    });

    it("does not block scheduler shutdown when a job ignores AbortSignal", async () => {
        let started = false;
        let observedSignal: AbortSignal | undefined;
        const scheduler = newScheduler(new JobLeaseStore(), { shutdownTimeoutMs: 100 });
        scheduler.register(
            baseJob({
                name: "hung-shutdown",
                run: ({ signal }) => {
                    started = true;
                    observedSignal = signal;
                    return new Promise<void>(() => undefined);
                },
            }),
        );
        const abortsBefore = await metricValue("job_aborts_total", {
            job: "hung-shutdown",
            reason: "shutdown",
        });
        scheduler.start();
        await waitFor(() => started);
        expect(await metricValue("job_active")).toBeGreaterThanOrEqual(1);

        const startedAt = Date.now();
        await scheduler.stop();
        const elapsed = Date.now() - startedAt;

        expect(elapsed).toBeLessThan(2_000);
        expect(observedSignal?.aborted).toBe(true);
        const lease = await JobLeaseModel.findById("hung-shutdown").exec();
        expect(lease?.owner).toBeNull();
        expect(lease?.lastStatus).toBe("failure");
        expect(lease?.lastError).toBe("aborted: scheduler shutdown");
        expect(
            (await metricValue("job_aborts_total", {
                job: "hung-shutdown",
                reason: "shutdown",
            })) - abortsBefore,
        ).toBe(1);
        expect(await metricValue("job_active")).toBe(0);
    });

    it("bounds shutdown time when lease release itself hangs", async () => {
        const store = new JobLeaseStore();
        vi.spyOn(store, "release").mockImplementation(() => new Promise<boolean>(() => undefined));
        const scheduler = newScheduler(store, { shutdownTimeoutMs: 60 });
        let ran = false;
        scheduler.register(
            baseJob({
                name: "hung-release",
                run: async () => {
                    ran = true;
                },
            }),
        );
        const timedOutBefore = await metricValue("job_scheduler_shutdowns_total", {
            outcome: "timed_out",
        });
        scheduler.start();
        await waitFor(() => ran);

        const startedAt = Date.now();
        await scheduler.stop();
        const elapsed = Date.now() - startedAt;

        expect(elapsed).toBeGreaterThanOrEqual(45);
        expect(elapsed).toBeLessThan(1_500);
        expect(
            (await metricValue("job_scheduler_shutdowns_total", { outcome: "timed_out" })) -
                timedOutBefore,
        ).toBe(1);
    });

    it("enforces the configured job timeout, cleans up, and lets another job run", async () => {
        let slowAborted = false;
        let fastRan = false;
        const scheduler = newScheduler();
        scheduler.register(
            baseJob({
                name: "slow-timeout",
                timeoutMs: 60,
                run: ({ signal }) =>
                    new Promise<void>(() => {
                        signal.addEventListener("abort", () => {
                            slowAborted = true;
                        });
                    }),
            }),
        );
        scheduler.register(
            baseJob({
                name: "fast-unrelated",
                intervalMs: 1_000,
                run: async () => {
                    fastRan = true;
                },
            }),
        );
        const timeoutsBefore = await metricValue("job_timeouts_total", {
            job: "slow-timeout",
        });
        const abortBefore = await metricValue("job_aborts_total", {
            job: "slow-timeout",
            reason: "timeout",
        });

        scheduler.start();
        await waitFor(() => fastRan);
        await waitFor(async () => {
            const doc = await JobLeaseModel.findById("slow-timeout").exec();
            return doc?.owner === null && doc?.lastStatus === "failure";
        });

        expect(slowAborted).toBe(true);
        const lease = await JobLeaseModel.findById("slow-timeout").exec();
        expect(lease?.lastError).toBe("timed out after 60ms");
        expect(
            (await metricValue("job_timeouts_total", { job: "slow-timeout" })) - timeoutsBefore,
        ).toBe(1);
        expect(
            (await metricValue("job_aborts_total", {
                job: "slow-timeout",
                reason: "timeout",
            })) - abortBefore,
        ).toBe(1);
        expect(await metricValue("job_active")).toBe(0);
        await scheduler.stop();
    });

    it("does not start a job when shutdown lands during lease acquisition", async () => {
        const store = new JobLeaseStore();
        const originalAcquire = store.tryAcquire.bind(store);
        vi.spyOn(store, "tryAcquire").mockImplementation(async (name, owner, leaseMs) => {
            await new Promise((resolve) => setTimeout(resolve, 40));
            return originalAcquire(name, owner, leaseMs);
        });
        let ran = false;
        const scheduler = newScheduler(store);
        scheduler.register(
            baseJob({
                name: "shutdown-during-acquire",
                run: async () => {
                    ran = true;
                },
            }),
        );
        scheduler.start();
        await new Promise((resolve) => setTimeout(resolve, 5));
        await scheduler.stop();

        expect(ran).toBe(false);
        const lease = await JobLeaseModel.findById("shutdown-during-acquire").exec();
        // Either the acquisition finished before shutdown and the lease was safely abandoned,
        // or it was contended/released without running the handler.
        if (lease) {
            expect(lease.owner).toBeNull();
            expect(lease.lastError).toBe("aborted: scheduler shutdown");
            expect(lease.lastStatus).toBe("failure");
        }
    });

    it("prevents overlapping ticks for one job while allowing unrelated jobs", async () => {
        let concurrent = 0;
        let maxConcurrent = 0;
        let runs = 0;
        let unrelated = false;
        const scheduler = newScheduler();
        scheduler.register(
            baseJob({
                name: "overlap-guard",
                intervalMs: 10,
                run: async () => {
                    concurrent += 1;
                    maxConcurrent = Math.max(maxConcurrent, concurrent);
                    runs += 1;
                    await new Promise((resolve) => setTimeout(resolve, 60));
                    concurrent -= 1;
                },
            }),
        );
        scheduler.register(
            baseJob({
                name: "unrelated-while-busy",
                intervalMs: 1_000,
                run: async () => {
                    unrelated = true;
                },
            }),
        );
        scheduler.start();
        await waitFor(() => unrelated);
        await waitFor(() => runs >= 2 && concurrent === 0);

        expect(maxConcurrent).toBe(1);
        expect(concurrent).toBe(0);
        await scheduler.stop();
    });

    it("survives a database error during lease acquisition and runs on the next tick", async () => {
        const store = new JobLeaseStore();
        let attempts = 0;
        const originalAcquire = store.tryAcquire.bind(store);
        vi.spyOn(store, "tryAcquire").mockImplementation(async (name, owner, leaseMs) => {
            attempts += 1;
            if (attempts === 1) throw new Error("mongo pool timeout");
            return originalAcquire(name, owner, leaseMs);
        });
        const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);
        let ran = false;
        const scheduler = newScheduler(store);
        scheduler.register(
            baseJob({
                name: "acquire-db-error",
                run: async () => {
                    ran = true;
                },
            }),
        );
        const failuresBefore = await metricValue("job_lease_failures_total", {
            job: "acquire-db-error",
            operation: "acquire",
        });
        const outcomesBefore = await metricValue("job_lease_acquisitions_total", {
            job: "acquire-db-error",
            outcome: "error",
        });

        scheduler.start();
        await waitFor(() => ran);
        await waitFor(async () => {
            const doc = await JobLeaseModel.findById("acquire-db-error").exec();
            return doc?.owner === null && doc?.lastStatus === "success";
        });

        expect(
            (await metricValue("job_lease_failures_total", {
                job: "acquire-db-error",
                operation: "acquire",
            })) - failuresBefore,
        ).toBeGreaterThanOrEqual(1);
        expect(
            (await metricValue("job_lease_acquisitions_total", {
                job: "acquire-db-error",
                outcome: "error",
            })) - outcomesBefore,
        ).toBe(1);
        expect(
            (errorLog.mock.calls as unknown as [object, string][]).some(([, message]) =>
                String(message).includes("job scheduling failed"),
            ),
        ).toBe(true);
        await scheduler.stop();
    });

    it("cleans up lease and active gauge after an unexpected handler exception", async () => {
        const store = new JobLeaseStore();
        const renew = vi.spyOn(store, "renew");
        const scheduler = newScheduler(store);
        scheduler.register(
            baseJob({
                name: "unexpected-exception",
                maxAttempts: 1,
                run: async () => {
                    throw new Error("unexpected handler boom");
                },
            }),
        );
        const failuresBefore = await metricValue("job_runs_total", {
            job: "unexpected-exception",
            status: "failure",
        });
        const abortsBefore = await metricValue("job_aborts_total", {
            job: "unexpected-exception",
            reason: "timeout",
        });

        scheduler.start();
        await waitFor(async () => {
            const doc = await JobLeaseModel.findById("unexpected-exception").exec();
            return doc?.owner === null && doc?.lastStatus === "failure";
        });
        const doc = await JobLeaseModel.findById("unexpected-exception").exec();
        expect(doc?.lastError).toBe("unexpected handler boom");
        expect(
            (await metricValue("job_runs_total", {
                job: "unexpected-exception",
                status: "failure",
            })) - failuresBefore,
        ).toBe(1);
        expect(
            (await metricValue("job_aborts_total", {
                job: "unexpected-exception",
                reason: "timeout",
            })) - abortsBefore,
        ).toBe(0);
        expect(await metricValue("job_active")).toBe(0);
        // No lingering heartbeat after the run failed and released its lease.
        const renewCallsAtFinish = renew.mock.calls.length;
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(renew.mock.calls.length).toBe(renewCallsAtFinish);
        await scheduler.stop();
    });

    it("records acquisition success and renewal success with bounded labels", async () => {
        const scheduler = newScheduler();
        let releaseNow: (() => void) | undefined;
        scheduler.register(
            baseJob({
                name: "metric-lifecycle",
                leaseMs: 180,
                run: async () => {
                    await new Promise<void>((resolve) => {
                        releaseNow = resolve;
                    });
                },
            }),
        );
        const acquiredBefore = await metricValue("job_lease_acquisitions_total", {
            job: "metric-lifecycle",
            outcome: "acquired",
        });
        const renewalsBefore = await metricValue("job_lease_renewals_total", {
            job: "metric-lifecycle",
            outcome: "success",
        });

        scheduler.start();
        try {
            await waitFor(async () => releaseNow !== undefined);
            await waitFor(
                async () =>
                    (await metricValue("job_lease_renewals_total", {
                        job: "metric-lifecycle",
                        outcome: "success",
                    })) > renewalsBefore,
            );
            expect(
                (await metricValue("job_lease_acquisitions_total", {
                    job: "metric-lifecycle",
                    outcome: "acquired",
                })) - acquiredBefore,
            ).toBeGreaterThanOrEqual(1);
        } finally {
            releaseNow?.();
            await scheduler.stop();
        }

        const text = await MetricsRegistry.get().render();
        const jobLines = text.split("\n").filter((line) => line.startsWith("job_"));
        for (const line of jobLines) {
            expect(line).not.toMatch(/payload=|email=|user_id=|error_message=/);
        }
    });
});
