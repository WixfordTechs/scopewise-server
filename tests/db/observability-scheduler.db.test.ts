import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { JobScheduler } from "@shared/jobs/job.scheduler.js";
import { JobLeaseModel } from "@shared/jobs/job-lease.model.js";
import { JobLeaseStore } from "@shared/jobs/job-lease.store.js";
import { connectIsolatedDb } from "./helpers.js";

let cleanup: () => Promise<void>;
const schedulers: JobScheduler[] = [];

beforeAll(async () => {
    cleanup = await connectIsolatedDb("observability-scheduler");
    await JobLeaseModel.init();
});

afterEach(async () => {
    await Promise.all(schedulers.splice(0).map((s) => s.stop()));
    await JobLeaseModel.deleteMany({});
});

afterAll(async () => {
    await cleanup();
});

const newScheduler = (
    options: ConstructorParameters<typeof JobScheduler>[1] = {},
): JobScheduler => {
    const scheduler = new JobScheduler(new JobLeaseStore(), { pollMs: 20, ...options });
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

describe("scheduler observability (M2-T10)", () => {
    it("records success runs with duration and last-success, no retries", async () => {
        const scheduler = newScheduler();
        scheduler.register({
            name: "obs-success",
            intervalMs: 60_000,
            run: async () => undefined,
        });
        const runsBefore = await metricValue("job_runs_total", {
            job: "obs-success",
            status: "success",
        });
        const retriesBefore = await metricValue("job_retries_total", { job: "obs-success" });

        scheduler.start();
        try {
            await waitFor(
                async () =>
                    (await metricValue("job_runs_total", {
                        job: "obs-success",
                        status: "success",
                    })) > runsBefore,
            );
        } finally {
            await scheduler.stop();
        }

        expect(
            (await metricValue("job_runs_total", { job: "obs-success", status: "success" })) -
                runsBefore,
        ).toBe(1);
        expect(
            (await metricValue("job_retries_total", { job: "obs-success" })) - retriesBefore,
        ).toBe(0);
        const lastSuccess = await metricValue("job_last_success_timestamp_seconds", {
            job: "obs-success",
        });
        expect(lastSuccess).toBeGreaterThan(0);
    });

    it("counts each retry and the final failure outcome", async () => {
        const scheduler = newScheduler();
        let attempts = 0;
        scheduler.register({
            name: "obs-always-fails",
            intervalMs: 60_000,
            maxAttempts: 3,
            retryBaseDelayMs: 10,
            run: async () => {
                attempts += 1;
                throw new Error("downstream down");
            },
        });
        const retriesBefore = await metricValue("job_retries_total", { job: "obs-always-fails" });
        const failuresBefore = await metricValue("job_runs_total", {
            job: "obs-always-fails",
            status: "failure",
        });

        scheduler.start();
        try {
            await waitFor(
                async () =>
                    (await metricValue("job_runs_total", {
                        job: "obs-always-fails",
                        status: "failure",
                    })) > failuresBefore,
            );
        } finally {
            await scheduler.stop();
        }

        expect(attempts).toBe(3);
        // 3 attempts = 2 retries beyond the first.
        expect(
            (await metricValue("job_retries_total", { job: "obs-always-fails" })) - retriesBefore,
        ).toBe(2);
        expect(
            (await metricValue("job_runs_total", { job: "obs-always-fails", status: "failure" })) -
                failuresBefore,
        ).toBe(1);
    });

    it("counts a lease lost before release", async () => {
        const scheduler = newScheduler({ owner: "obs-owner-a" });
        let releaseNow: (() => void) | undefined;
        scheduler.register({
            name: "obs-lease-loss",
            intervalMs: 60_000,
            leaseMs: 3_000,
            run: async () => {
                await new Promise<void>((resolve) => {
                    releaseNow = resolve;
                });
            },
        });
        const leaseBefore = await metricValue("job_lease_lost_total", { job: "obs-lease-loss" });

        scheduler.start();
        try {
            await waitFor(async () => releaseNow !== undefined);
            // Another owner steals the lease while the run is still going.
            await JobLeaseModel.updateOne(
                { _id: "obs-lease-loss" },
                { $set: { owner: "obs-owner-b" } },
            );
            releaseNow?.();
            await waitFor(
                async () =>
                    (await metricValue("job_lease_lost_total", { job: "obs-lease-loss" })) >
                    leaseBefore,
            );
        } finally {
            await scheduler.stop();
        }

        expect(
            (await metricValue("job_lease_lost_total", { job: "obs-lease-loss" })) - leaseBefore,
        ).toBe(1);
    });
});
