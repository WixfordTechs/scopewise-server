import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { JobLeaseModel } from "@shared/jobs/job-lease.model.js";
import { JobLeaseStore } from "@shared/jobs/job-lease.store.js";
import { JobScheduler } from "@shared/jobs/job.scheduler.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Scheduler/lease recovery safety (M2-T13).
 *
 * These are the operational properties an on-call engineer relies on:
 *   - a crashed owner's stale lease is recovered (it never blocks forever),
 *   - a stale worker that lost its lease cannot overwrite the new owner's
 *     recorded state when it finally finishes,
 *   - shutdown stops new work and waits for the active run,
 *   - a restart resumes the job with no overlapping execution beyond the
 *     scheduler's documented at-most-one-owner guarantee.
 *
 * Lease semantics (expiry, heartbeat, retry, interval) are unchanged.
 */

let cleanup: () => Promise<void>;
const schedulers: JobScheduler[] = [];

beforeAll(async () => {
    cleanup = await connectIsolatedDb("recovery-lease-safety");
    await JobLeaseModel.init();
});

afterEach(async () => {
    await Promise.all(schedulers.splice(0).map((s) => s.stop()));
    await JobLeaseModel.deleteMany({});
});

afterAll(async () => {
    await cleanup();
});

const newScheduler = (owner: string): JobScheduler => {
    const scheduler = new JobScheduler(new JobLeaseStore(), { owner, pollMs: 20 });
    schedulers.push(scheduler);
    return scheduler;
};

const waitFor = async (check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("condition not met within timeout");
};

describe("scheduler crash and lease recovery (M2-T13)", () => {
    it("recovers a crashed owner's stale lease and runs the job", async () => {
        const jobName = "recovery-crashed-owner";
        // A previous process died mid-run: owner still recorded, expiry passed.
        await JobLeaseModel.create({
            _id: jobName,
            owner: "crashed-process",
            nextRunAt: new Date(Date.now() - 60_000),
            lastStartedAt: new Date(Date.now() - 120_000),
        });

        let runs = 0;
        const scheduler = newScheduler("recovery-new-owner");
        scheduler.register({
            name: jobName,
            intervalMs: 60_000,
            run: async () => {
                runs += 1;
            },
        });
        scheduler.start();

        await waitFor(async () => runs >= 1);
        await waitFor(
            async () => (await JobLeaseModel.findById(jobName).exec())?.lastStatus === "success",
        );

        const lease = await JobLeaseModel.findById(jobName).exec();
        expect(lease?.owner).toBeNull();
        expect(lease?.lastStatus).toBe("success");
        // The recovered run is recorded as a success for the job, and the
        // lease is free for the next interval instead of staying stuck.
        expect(lease?.nextRunAt).toBeInstanceOf(Date);
    });

    it("prevents a stale worker from overwriting the new owner's lease state", async () => {
        const jobName = "recovery-stale-worker";
        const finishingAt = new Date("2026-01-02T03:04:05.000Z");
        // New owner's next run is in the future, so the stale scheduler cannot
        // legitimately re-acquire the lease while this test asserts.
        const newOwnerNextRun = new Date(Date.now() + 60_000);
        let releaseRun: (() => void) | undefined;

        const stale = newScheduler("stale-owner");
        stale.register({
            name: jobName,
            intervalMs: 60_000,
            // Short lease so the heartbeat detects the takeover quickly.
            leaseMs: 300,
            run: async ({ signal }) =>
                new Promise<void>((resolve) => {
                    releaseRun = resolve;
                    signal.addEventListener("abort", () => resolve(), { once: true });
                }),
        });
        stale.start();
        await waitFor(async () => releaseRun !== undefined);

        // The new owner takes the lease and records a newer successful run
        // while the stale worker is still executing.
        await JobLeaseModel.updateOne(
            { _id: jobName },
            {
                $set: {
                    owner: "new-owner",
                    lastStatus: "success",
                    lastFinishedAt: finishingAt,
                    nextRunAt: newOwnerNextRun,
                },
            },
        ).exec();

        // The stale worker finishes; its release must be a no-op.
        releaseRun?.();
        await waitFor(
            async () => (await JobLeaseModel.findById(jobName).exec())?.owner === "new-owner",
        );
        // Give the release attempt time to land (it should not match).
        await new Promise((resolve) => setTimeout(resolve, 300));

        const lease = await JobLeaseModel.findById(jobName).exec();
        expect(lease?.owner).toBe("new-owner");
        expect(lease?.lastStatus).toBe("success");
        expect(lease?.lastFinishedAt?.toISOString()).toBe(finishingAt.toISOString());
        expect(lease?.lastError).toBeUndefined();
        expect(lease?.nextRunAt.toISOString()).toBe(newOwnerNextRun.toISOString());
    });

    it("stops new work on shutdown and waits for the active run", async () => {
        const jobName = "recovery-shutdown-wait";
        let started = 0;
        let finished = 0;
        let releaseRun: (() => void) | undefined;

        const scheduler = newScheduler("shutdown-owner");
        scheduler.register({
            name: jobName,
            intervalMs: 100,
            run: async () => {
                started += 1;
                await new Promise<void>((resolve) => {
                    releaseRun = resolve;
                });
                finished += 1;
            },
        });
        scheduler.start();
        await waitFor(async () => releaseRun !== undefined);

        const startedAtStop = started;
        const stopping = scheduler.stop();
        // No new run starts while the active one is still finishing.
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(started).toBe(startedAtStop);

        releaseRun?.();
        await stopping;
        expect(finished).toBe(1);
        expect(started).toBe(startedAtStop);

        // After shutdown the lease is released, so a restart is immediate.
        const lease = await JobLeaseModel.findById(jobName).exec();
        expect(lease?.owner).toBeNull();
    });

    it("resumes after a restart without overlapping execution", async () => {
        const jobName = "recovery-restart-no-overlap";
        let concurrent = 0;
        let maxConcurrent = 0;
        let runsA = 0;
        let runsB = 0;

        const run = (counter: () => void) => async (): Promise<void> => {
            concurrent += 1;
            maxConcurrent = Math.max(maxConcurrent, concurrent);
            counter();
            await new Promise((resolve) => setTimeout(resolve, 30));
            concurrent -= 1;
        };

        const a = newScheduler("restart-a");
        a.register({
            name: jobName,
            intervalMs: 100,
            run: run(() => {
                runsA += 1;
            }),
        });
        a.start();
        await waitFor(async () => runsA >= 1);
        await a.stop();

        const b = newScheduler("restart-b");
        b.register({
            name: jobName,
            intervalMs: 100,
            run: run(() => {
                runsB += 1;
            }),
        });
        b.start();
        await waitFor(async () => runsB >= 1);
        await b.stop();

        expect(runsA).toBeGreaterThanOrEqual(1);
        expect(runsB).toBeGreaterThanOrEqual(1);
        // At most one run for a job at a time, including across the handover.
        expect(maxConcurrent).toBe(1);
        // Shutdown asks the running handler to stop and bounds its own wait, so `stop()` can return
        // while a handler that ignores the signal is still finishing (see `runWithAbort`). This
        // handler has no signal to honour and sleeps 30 ms, so the body is allowed to settle before
        // the counter is read; the property under test is that no second run ever overlapped it.
        await waitFor(async () => concurrent === 0, 2_000);
        expect(concurrent).toBe(0);
    });
});
