import type { Express } from "express";
import request from "supertest";
import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { outbox_collection } from "@shared/outbox/outbox.constants.js";
import { jobScheduler } from "@shared/jobs/job.scheduler.js";
import { markStartupComplete } from "@shared/lifecycle.js";
import { connectIsolatedDbWithHandle, type IsolatedDb } from "./helpers.js";

/**
 * Readiness states over HTTP with a real database (M2-T12).
 *
 * Covers what the existing health suite does not:
 *   - scheduler start / stop / restart reporting (no stale readiness),
 *   - an optional subsystem (notifications/outbox) that is `not_configured`
 *     without making the service unhealthy,
 *   - outbox backlog/dead letters never changing readiness or the response
 *     schema (no thresholds are invented).
 */

const outbox_event_type = "user.verification_code.requested";

let app: Express;
let isolated: IsolatedDb;

beforeAll(async () => {
    isolated = await connectIsolatedDbWithHandle("health-states");
    await Promise.all([OutboxModel.init()]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
    markStartupComplete();
});

afterAll(async () => {
    await jobScheduler.stop();
    if (mongoose.connection.readyState === mongoose.ConnectionStates.connected) {
        await isolated.cleanup();
    } else {
        await mongoose.disconnect().catch(() => undefined);
    }
});

const readyBody = async () => {
    const res = await request(app).get("/health/ready");
    return { res, data: res.body.data as Record<string, unknown> };
};

describe("scheduler startup and shutdown in readiness (M2-T12)", () => {
    it("is not ready while the scheduler has not started", async () => {
        expect(jobScheduler.isStarted()).toBe(false);

        const { res, data } = await readyBody();
        expect(res.status).toBe(503);
        expect((data.dependencies as Record<string, unknown>).scheduler).toBe("not_configured");
        // Liveness never depends on the scheduler.
        const live = await request(app).get("/health/live");
        expect(live.status).toBe(200);
    });

    it("becomes ready when the scheduler starts", async () => {
        jobScheduler.start();
        try {
            const { res, data } = await readyBody();
            expect(res.status).toBe(200);
            expect(data.status).toBe("ok");
            expect((data.dependencies as Record<string, unknown>).scheduler).toBe("healthy");
            // No outbox worker registered in this process: reported honestly,
            // and readiness is unaffected by the optional subsystem.
            expect((data.dependencies as Record<string, unknown>).notifications).toBe(
                "not_configured",
            );
        } finally {
            // leave started for the next test
        }
    });

    it("turns unready when the scheduler stops, and ready again when it restarts", async () => {
        await jobScheduler.stop();
        expect(jobScheduler.isStarted()).toBe(false);

        const stopped = await readyBody();
        expect(stopped.res.status).toBe(503);
        expect((stopped.data.dependencies as Record<string, unknown>).scheduler).toBe(
            "not_configured",
        );
        // Database itself is still up: the scheduler is the failing dependency.
        expect(stopped.data.database).toBe("up");

        // Liveness is independent of scheduler lifecycle.
        expect((await request(app).get("/health/live")).status).toBe(200);

        jobScheduler.start();
        const restarted = await readyBody();
        expect(restarted.res.status).toBe(200);
        expect((restarted.data.dependencies as Record<string, unknown>).scheduler).toBe("healthy");
    });

    it("reports notifications healthy only once the outbox worker is registered", async () => {
        await jobScheduler.stop();
        jobScheduler.register({
            name: "outbox-delivery",
            intervalMs: 60_000,
            run: async () => undefined,
        });
        jobScheduler.start();

        const { res, data } = await readyBody();
        expect(res.status).toBe(200);
        expect((data.dependencies as Record<string, unknown>).notifications).toBe("healthy");
    });
});

describe("outbox backlog never changes readiness (M2-T12)", () => {
    const seedOutbox = async (): Promise<void> => {
        const collection = mongoose.connection.collection(outbox_collection);
        const now = new Date();
        await collection.insertMany([
            {
                eventId: "health-pending-1",
                aggregateType: "user",
                aggregateId: "user_65f000000000000000000001",
                type: outbox_event_type,
                payload: { to: "customer@example.test", code: "123456" },
                status: "pending",
                attempts: 0,
                nextAttemptAt: now,
                createdAt: now,
                updatedAt: now,
            },
            {
                eventId: "health-failed-1",
                aggregateType: "user",
                aggregateId: "user_65f000000000000000000002",
                type: outbox_event_type,
                payload: { to: "customer@example.test" },
                status: "failed",
                attempts: 5,
                lastError: "provider rejected message",
                nextAttemptAt: now,
                createdAt: now,
                updatedAt: now,
            },
            {
                eventId: "health-unhandled-1",
                aggregateType: "user",
                aggregateId: "user_65f000000000000000000003",
                type: "legacy.unhandled_event",
                payload: { to: "customer@example.test" },
                status: "pending",
                attempts: 0,
                nextAttemptAt: now,
                createdAt: now,
                updatedAt: now,
            },
        ]);
    };

    it("stays ready with pending, dead-letter and unhandled events present", async () => {
        await seedOutbox();

        const { res, data } = await readyBody();
        expect(res.status).toBe(200);
        expect(data.database).toBe("up");
        expect(data.status).toBe("ok");
    });

    it("keeps the documented response schema and never exposes backlog details", async () => {
        const { res, data } = await readyBody();

        // Exact schema: nothing was added for outbox/backlog reporting.
        expect(Object.keys(data).sort()).toEqual([
            "database",
            "dependencies",
            "environment",
            "status",
            "uptimeSeconds",
            "version",
        ]);
        expect(Object.keys(data.dependencies as object).sort()).toEqual([
            "database",
            "malwareScanner",
            "notifications",
            "scheduler",
            "storage",
        ]);
        expect(JSON.stringify(res.body)).not.toMatch(
            /pending|dead|attempts|backlog|payload|customer@example|123456|legacy\.unhandled/i,
        );
    });

    it("does not mutate outbox rows just by probing readiness", async () => {
        const before = await OutboxModel.find({}).sort({ eventId: 1 }).lean().exec();
        await readyBody();
        await request(app).get("/health");
        const after = await OutboxModel.find({}).sort({ eventId: 1 }).lean().exec();

        expect(after).toEqual(before);
        expect(after).toHaveLength(3);
    });
});
