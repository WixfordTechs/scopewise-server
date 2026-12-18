import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { JobScheduler } from "@shared/jobs/job.scheduler.js";
import { JobLeaseModel } from "@shared/jobs/job-lease.model.js";
import { JobLeaseStore } from "@shared/jobs/job-lease.store.js";
import { logger } from "@utils/logger.js";
import { connectIsolatedDb } from "./helpers.js";

let cleanup: () => Promise<void>;
const schedulers: JobScheduler[] = [];

beforeAll(async () => {
    cleanup = await connectIsolatedDb("observability-lease");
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

const metricValue = async (name: string, labels: Record<string, string>): Promise<number> => {
    const text = await MetricsRegistry.get().render();
    for (const line of text.split("\n")) {
        if (
            line.startsWith(`${name}{`) &&
            Object.entries(labels).every(([key, value]) => line.includes(`${key}="${value}"`))
        ) {
            return Number(line.trim().split(/\s+/).pop());
        }
    }
    return 0;
};

const waitFor = async (check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("condition not met within timeout");
};

describe("scheduler lease observability (M2-T10)", () => {
    it("counts an acquisition that another owner is holding", async () => {
        const store = new JobLeaseStore();
        // A different live owner holds a long lease.
        expect(await store.acquire("lease-contended", "other-owner", 60_000)).toBe(true);

        const scheduler = newScheduler(store);
        scheduler.register({
            name: "lease-contended",
            intervalMs: 60_000,
            run: async () => undefined,
        });

        const before = await metricValue("job_lease_failures_total", {
            job: "lease-contended",
            operation: "acquire",
        });

        scheduler.start();
        try {
            await waitFor(
                async () =>
                    (await metricValue("job_lease_failures_total", {
                        job: "lease-contended",
                        operation: "acquire",
                    })) > before,
            );
        } finally {
            await scheduler.stop();
        }

        expect(
            (await metricValue("job_lease_failures_total", {
                job: "lease-contended",
                operation: "acquire",
            })) - before,
        ).toBeGreaterThanOrEqual(1);
        // Contention is not a lease loss: the leader still owns a healthy lease.
        expect(await metricValue("job_lease_lost_total", { job: "lease-contended" })).toBe(0);
    });

    it("counts renewal errors separately from lease loss", async () => {
        const store = new JobLeaseStore();
        const renewError = new Error("mongo primary unavailable");
        let renewCalls = 0;
        // Fail the first heartbeat renewal with a driver-style error, then behave.
        vi.spyOn(store, "renew").mockImplementation(async (name, owner, leaseMs) => {
            renewCalls += 1;
            if (renewCalls === 1) throw renewError;
            return JobLeaseStore.prototype.renew.call(store, name, owner, leaseMs);
        });

        const scheduler = newScheduler(store);
        let releaseNow: (() => void) | undefined;
        scheduler.register({
            name: "lease-renew-error",
            intervalMs: 60_000,
            leaseMs: 300,
            run: async () => {
                await new Promise<void>((resolve) => {
                    releaseNow = resolve;
                });
            },
        });

        const failuresBefore = await metricValue("job_lease_failures_total", {
            job: "lease-renew-error",
            operation: "renew",
        });
        const lostBefore = await metricValue("job_lease_lost_total", { job: "lease-renew-error" });

        scheduler.start();
        try {
            await waitFor(async () => renewCalls > 0);
            await waitFor(
                async () =>
                    (await metricValue("job_lease_failures_total", {
                        job: "lease-renew-error",
                        operation: "renew",
                    })) > failuresBefore,
            );
        } finally {
            releaseNow?.();
            await scheduler.stop();
        }

        expect(
            (await metricValue("job_lease_failures_total", {
                job: "lease-renew-error",
                operation: "renew",
            })) - failuresBefore,
        ).toBe(1);
        // The error path never also claims a lost lease for the same event.
        expect(
            (await metricValue("job_lease_lost_total", { job: "lease-renew-error" })) - lostBefore,
        ).toBe(0);
    });

    it("records recovery of an expired lease as a bounded signal and runs the job", async () => {
        // Simulate a crashed owner: lease row exists, owned, expiry in the past.
        await JobLeaseModel.create({
            _id: "lease-recovered",
            owner: "crashed-owner",
            nextRunAt: new Date(Date.now() - 60_000),
            lastStartedAt: new Date(Date.now() - 120_000),
        });

        let ran = false;
        const scheduler = newScheduler();
        scheduler.register({
            name: "lease-recovered",
            intervalMs: 60_000,
            run: async () => {
                ran = true;
            },
        });

        const before = await metricValue("job_lease_recovered_total", { job: "lease-recovered" });

        scheduler.start();
        try {
            await waitFor(async () => ran);
            await waitFor(
                async () =>
                    (await metricValue("job_lease_recovered_total", { job: "lease-recovered" })) >
                    before,
            );
        } finally {
            await scheduler.stop();
        }

        expect(
            (await metricValue("job_lease_recovered_total", { job: "lease-recovered" })) - before,
        ).toBe(1);
    });

    it("does not count a clean release as a recovered lease", async () => {
        const scheduler = newScheduler();
        scheduler.register({
            name: "lease-clean",
            intervalMs: 60_000,
            run: async () => undefined,
        });
        const before = await metricValue("job_lease_recovered_total", { job: "lease-clean" });

        scheduler.start();
        try {
            await waitFor(
                async () =>
                    (await metricValue("job_runs_total", {
                        job: "lease-clean",
                        status: "success",
                    })) > 0,
            );
        } finally {
            await scheduler.stop();
        }

        expect(await metricValue("job_lease_recovered_total", { job: "lease-clean" })).toBe(before);
    });

    it("persists a bounded abort reason on shutdown and logs scheduler lifecycle", async () => {
        const store = new JobLeaseStore();
        const scheduler = newScheduler(store);
        let started = false;
        scheduler.register({
            name: "lease-shutdown-abort",
            intervalMs: 60_000,
            run: async ({ signal }) => {
                started = true;
                await new Promise<void>((_resolve, reject) => {
                    signal.addEventListener(
                        "abort",
                        () => reject(new Error("run interrupted by shutdown")),
                        { once: true },
                    );
                });
            },
        });

        const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
        const captureLifecycle = async (): Promise<Record<string, unknown>[]> => {
            try {
                scheduler.start();
                // Wait for the run to be *inside* the job before aborting,
                // otherwise the abort lands before the job subscribes to it
                // (scheduler stop would then wait for a run that never finishes).
                await waitFor(async () => started);
                await scheduler.stop();
                return (info.mock.calls as unknown as [object, string][])
                    .map(([bindings, message]) => ({ ...bindings, message }))
                    .filter((entry) =>
                        String(entry["message"]).startsWith("job scheduler"),
                    ) as Record<string, unknown>[];
            } finally {
                info.mockRestore();
            }
        };
        const lifecycle = await captureLifecycle();

        const stored = await JobLeaseModel.findById("lease-shutdown-abort").exec();
        // Bounded abort reason, never the job's raw internal error text.
        expect(stored?.lastStatus).toBe("failure");
        expect(stored?.lastError).toBe("aborted: scheduler shutdown");

        const messages = lifecycle.map((entry) => entry["message"]);
        expect(messages).toContain("job scheduler started");
        expect(messages).toContain("job scheduler stopped");
        for (const entry of lifecycle) {
            // Lease owner (host:pid:uuid) is operational detail, not for logs here.
            expect(Object.keys(entry)).not.toContain("owner");
        }
    });

    it("logs an unexpected lease-loss termination with a bounded message", async () => {
        const store = new JobLeaseStore();
        const scheduler = newScheduler(store);
        scheduler.register({
            name: "lease-loss-abort",
            intervalMs: 60_000,
            leaseMs: 300,
            run: async ({ signal }) =>
                new Promise<void>((_resolve, reject) => {
                    signal.addEventListener("abort", () => reject(new Error("aborted")), {
                        once: true,
                    });
                }),
        });

        const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
        const failuresBefore = await metricValue("job_runs_total", {
            job: "lease-loss-abort",
            status: "failure",
        });
        const captureAborted = async (): Promise<{ job?: unknown; message?: unknown }[]> => {
            try {
                scheduler.start();
                await waitFor(
                    async () =>
                        (await JobLeaseModel.findById("lease-loss-abort").exec())?.owner !==
                        undefined,
                );
                // A second owner takes the lease out from under the running job.
                await JobLeaseModel.updateOne(
                    { _id: "lease-loss-abort" },
                    { $set: { owner: "thief-owner" } },
                );
                await waitFor(
                    async () =>
                        (await metricValue("job_runs_total", {
                            job: "lease-loss-abort",
                            status: "failure",
                        })) > failuresBefore,
                );
                return (error.mock.calls as unknown as [object, string][])
                    .map(([bindings, message]) => ({ ...bindings, message }))
                    .filter((entry) =>
                        String(entry["message"]).includes("aborted after lease loss"),
                    );
            } finally {
                error.mockRestore();
                await scheduler.stop();
            }
        };
        const abortedMessages = await captureAborted();

        expect(abortedMessages.length).toBeGreaterThanOrEqual(1);
        for (const entry of abortedMessages) {
            expect(entry).toHaveProperty("job", "lease-loss-abort");
            expect(JSON.stringify(entry)).not.toContain("thief-owner");
        }
    });
});
