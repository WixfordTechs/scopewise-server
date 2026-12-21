import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { JobLeaseModel } from "@shared/jobs/job-lease.model.js";
import { JobLeaseStore } from "@shared/jobs/job-lease.store.js";
import { JobScheduler } from "@shared/jobs/job.scheduler.js";
import type { JobDefinition } from "@shared/jobs/job.types.js";
import { connectIsolatedDb } from "./helpers.js";

let cleanup: () => Promise<void>;
const schedulers: JobScheduler[] = [];

beforeAll(async () => {
    cleanup = await connectIsolatedDb("jobs");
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

const waitFor = async (condition: () => boolean | Promise<boolean>, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error("waitFor timed out");
        await new Promise((resolve) => setTimeout(resolve, 15));
    }
};

const lease = (name: string) => JobLeaseModel.findById(name).lean().exec();

describe("JobLeaseStore", () => {
    const store = new JobLeaseStore();

    it("grants the lease to one owner at a time", async () => {
        const results = await Promise.all([
            store.acquire("exclusive", "a", 10_000),
            store.acquire("exclusive", "b", 10_000),
            store.acquire("exclusive", "c", 10_000),
        ]);

        expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("lets another owner take over once the lease has lapsed", async () => {
        expect(await store.acquire("lapse", "a", 30)).toBe(true);
        expect(await store.acquire("lapse", "b", 30)).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(await store.acquire("lapse", "b", 10_000)).toBe(true);
        expect(await store.renew("lapse", "a", 10_000)).toBe(false);
        expect(await store.renew("lapse", "b", 10_000)).toBe(true);
    });

    it("holds the job until the interval elapses after release", async () => {
        await store.acquire("interval", "a", 10_000);
        const startedAt = new Date();
        const released = await store.release("interval", "a", 120, {
            status: "success",
            startedAt,
            finishedAt: new Date(),
        });

        expect(released).toBe(true);
        expect(await store.acquire("interval", "b", 10_000)).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 160));
        expect(await store.acquire("interval", "b", 10_000)).toBe(true);
    });

    it("refuses to release a lease the caller no longer owns", async () => {
        await store.acquire("foreign", "a", 10_000);
        const released = await store.release("foreign", "b", 1_000, {
            status: "success",
            startedAt: new Date(),
            finishedAt: new Date(),
        });

        expect(released).toBe(false);
        expect((await lease("foreign"))?.owner).toBe("a");
    });
});

describe("JobScheduler", () => {
    const baseJob = (overrides: Partial<JobDefinition> & Pick<JobDefinition, "name" | "run">) => ({
        intervalMs: 60_000,
        retryBaseDelayMs: 5,
        ...overrides,
    });

    it("runs a job once across competing instances and records the outcome", async () => {
        let runs = 0;
        const job = baseJob({
            name: "single",
            run: async () => {
                runs += 1;
                await new Promise((resolve) => setTimeout(resolve, 40));
            },
        });
        const a = newScheduler("a");
        const b = newScheduler("b");
        a.register(job);
        b.register(job);
        a.start();
        b.start();

        await waitFor(async () => (await lease("single"))?.lastStatus === "success");
        await new Promise((resolve) => setTimeout(resolve, 100));

        const doc = await lease("single");
        expect(runs).toBe(1);
        expect(doc?.owner).toBeNull();
        expect(doc?.lastDurationMs).toBeGreaterThanOrEqual(30);
    });

    it("runs again after the interval", async () => {
        let runs = 0;
        const scheduler = newScheduler("a");
        scheduler.register(
            baseJob({
                name: "repeat",
                intervalMs: 40,
                run: async () => {
                    runs += 1;
                },
            }),
        );
        scheduler.start();

        await waitFor(() => runs >= 3);
    });

    it("retries a failing attempt and succeeds", async () => {
        const attempts: number[] = [];
        const scheduler = newScheduler("a");
        scheduler.register(
            baseJob({
                name: "flaky",
                maxAttempts: 3,
                run: async ({ attempt }) => {
                    attempts.push(attempt);
                    if (attempt < 3) throw new Error("transient");
                },
            }),
        );
        scheduler.start();

        await waitFor(async () => (await lease("flaky"))?.lastStatus === "success");
        expect(attempts).toEqual([1, 2, 3]);
        expect((await lease("flaky"))?.lastError).toBeUndefined();
    });

    it("records a failure after exhausting attempts and waits for the next interval", async () => {
        let runs = 0;
        const scheduler = newScheduler("a");
        scheduler.register(
            baseJob({
                name: "broken",
                maxAttempts: 2,
                run: async () => {
                    runs += 1;
                    throw new Error("always fails");
                },
            }),
        );
        scheduler.start();

        await waitFor(async () => (await lease("broken"))?.lastStatus === "failure");
        await new Promise((resolve) => setTimeout(resolve, 80));

        const doc = await lease("broken");
        expect(runs).toBe(2);
        expect(doc?.lastError).toBe("always fails");
        expect(doc?.owner).toBeNull();
    });

    it("skips disabled jobs", async () => {
        let runs = 0;
        const scheduler = newScheduler("a");
        scheduler.register(
            baseJob({
                name: "off",
                isEnabled: () => false,
                run: async () => {
                    runs += 1;
                },
            }),
        );
        scheduler.start();
        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(runs).toBe(0);
        expect(await lease("off")).toBeNull();
    });

    it("aborts the running job on stop and waits for it to settle", async () => {
        let aborted = false;
        let started = false;
        const scheduler = newScheduler("a");
        scheduler.register(
            baseJob({
                name: "long",
                run: ({ signal }) =>
                    new Promise<void>((resolve) => {
                        started = true;
                        signal.addEventListener("abort", () => {
                            aborted = true;
                            resolve();
                        });
                    }),
            }),
        );
        scheduler.start();
        await waitFor(() => started);

        await scheduler.stop();

        expect(aborted).toBe(true);
        expect((await lease("long"))?.owner).toBeNull();
    });

    it("aborts the run when the lease is lost to another owner", async () => {
        let aborted = false;
        let started = false;
        const scheduler = newScheduler("a");
        scheduler.register(
            baseJob({
                name: "stolen",
                leaseMs: 120,
                run: ({ signal }) =>
                    new Promise<void>((resolve) => {
                        started = true;
                        signal.addEventListener("abort", () => {
                            aborted = true;
                            resolve();
                        });
                    }),
            }),
        );
        scheduler.start();
        await waitFor(() => started);

        await JobLeaseModel.updateOne({ _id: "stolen" }, { $set: { owner: "thief" } });

        await waitFor(() => aborted);
    });

    it("keeps the lease alive past its duration while the job is still running", async () => {
        let finish!: () => void;
        const gate = new Promise<void>((resolve) => {
            finish = resolve;
        });
        const contender = new JobLeaseStore();
        const scheduler = newScheduler("a");
        scheduler.register(baseJob({ name: "heartbeat", leaseMs: 90, run: () => gate }));
        scheduler.start();
        await waitFor(async () => (await lease("heartbeat"))?.owner === "a");

        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(await contender.acquire("heartbeat", "b", 10_000)).toBe(false);

        finish();
        await waitFor(async () => (await lease("heartbeat"))?.lastStatus === "success");
    });

    it("rejects duplicate registrations and registrations after start", () => {
        const scheduler = newScheduler("a");
        const job = baseJob({ name: "dup", run: async () => undefined });
        scheduler.register(job);

        expect(() => scheduler.register(job)).toThrow(/already registered/);
        scheduler.start();
        expect(() => scheduler.register({ ...job, name: "late" })).toThrow(/after the scheduler/);
    });
});
