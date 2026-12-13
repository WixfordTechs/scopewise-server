import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { disconnectDb } from "@config/db.js";
import { JobLeaseModel } from "@shared/jobs/job-lease.model.js";
import { JobLeaseStore } from "@shared/jobs/job-lease.store.js";
import { JobScheduler } from "@shared/jobs/job.scheduler.js";
import { beginShutdown, isStartupComplete, markStartupComplete } from "@shared/lifecycle.js";
import { GetHealthStatusQuery } from "@modules/health/queries/get-health-status.query.js";
import { connectIsolatedDbWithHandle, type IsolatedDb } from "./helpers.js";

let isolated: IsolatedDb;
const schedulers: JobScheduler[] = [];

beforeAll(async () => {
    isolated = await connectIsolatedDbWithHandle("recovery-sched-shutdown");
    await JobLeaseModel.init();
});

afterEach(async () => {
    await Promise.all(schedulers.splice(0).map((s) => s.stop()));
    if (mongoose.connection.readyState === mongoose.ConnectionStates.connected) {
        await JobLeaseModel.deleteMany({});
    }
});

afterAll(async () => {
    if (mongoose.connection.readyState === mongoose.ConnectionStates.connected) {
        await isolated.cleanup();
    } else {
        await mongoose.disconnect().catch(() => undefined);
    }
});

const newScheduler = (owner: string, pollMs = 20): JobScheduler => {
    const scheduler = new JobScheduler(new JobLeaseStore(), { owner, pollMs });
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

describe("scheduler restart recovery (M2-T13)", () => {
    it("a fresh scheduler instance takes over the job after the old one stops", async () => {
        const jobName = "obs-restart-recovery";
        const runsBefore = await metricValue("job_runs_total", { job: jobName, status: "success" });

        // Instance A (the "old process") runs the job once.
        const a = newScheduler("restart-owner-a");
        let aRuns = 0;
        a.register({
            name: jobName,
            intervalMs: 500,
            run: async () => {
                aRuns += 1;
            },
        });
        a.start();
        await waitFor(async () => aRuns >= 1);
        await a.stop();
        expect(a.isStarted()).toBe(false);

        // Recovery: a brand-new scheduler (restarted process) registers the
        // same job and executes it — no duplicate-registration error, lease
        // is free after A's release.
        const b = newScheduler("restart-owner-b");
        let bRuns = 0;
        b.register({
            name: jobName,
            intervalMs: 500,
            run: async () => {
                bRuns += 1;
            },
        });
        b.start();
        await waitFor(async () => bRuns >= 1);
        await b.stop();

        // Recovery verified: each instance ran the job at least once and the
        // shared counter recorded both instances' successes.
        expect(aRuns).toBeGreaterThanOrEqual(1);
        expect(bRuns).toBeGreaterThanOrEqual(1);
        expect(
            (await metricValue("job_runs_total", { job: jobName, status: "success" })) - runsBefore,
        ).toBeGreaterThanOrEqual(2);
        const lastSuccess = await metricValue("job_last_success_timestamp_seconds", {
            job: jobName,
        });
        expect(lastSuccess).toBeGreaterThan(0);
    });

    it("startup-complete before scheduler start still reports honestly", async () => {
        // Global singleton is not started by this file's schedulers.
        const { jobScheduler } = await import("@shared/jobs/job.scheduler.js");
        expect(jobScheduler.isStarted()).toBe(false);
        expect(isStartupComplete()).toBe(false);
        const status = await GetHealthStatusQuery.execute();
        expect(status.dependencies.scheduler).toBe("not_configured");
        expect(status.status).toBe("degraded");
    });
});

describe("shutdown during a database outage (M2-T13)", () => {
    it("disconnectDb and scheduler stop resolve safely when already disconnected", async () => {
        markStartupComplete();
        beginShutdown();

        // Readiness is already false (shutdown gate) before we touch resources.
        const before = await GetHealthStatusQuery.execute();
        expect(before.status).toBe("degraded");

        // Simulate the outage: drop the connection mid-process.
        await mongoose.disconnect();
        expect(mongoose.connection.readyState).not.toBe(mongoose.ConnectionStates.connected);

        // Shutdown steps used by server.ts must not throw on a dead DB.
        await expect(disconnectDb()).resolves.toBeUndefined();

        const scheduler = newScheduler("shutdown-outage-owner");
        scheduler.register({
            name: "obs-shutdown-outage",
            intervalMs: 60_000,
            run: async () => undefined,
        });
        scheduler.start();
        await expect(scheduler.stop()).resolves.toBeUndefined();
        expect(scheduler.isStarted()).toBe(false);

        // Readiness stays degraded (shutdown + DB down) — never flips back.
        const after = await GetHealthStatusQuery.execute();
        expect(after.status).toBe("degraded");
        expect(after.database).toBe("down");
    });
});
