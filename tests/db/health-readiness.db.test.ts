import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GetHealthStatusQuery } from "@modules/health/queries/get-health-status.query.js";
import { JobLeaseModel } from "@shared/jobs/job-lease.model.js";
import { JobLeaseStore } from "@shared/jobs/job-lease.store.js";
import { JobScheduler } from "@shared/jobs/job.scheduler.js";
import {
    beginShutdown,
    isStartupComplete,
    isShuttingDown,
    markStartupComplete,
} from "@shared/lifecycle.js";
import mongoose from "mongoose";
import { connectIsolatedDbWithHandle, type IsolatedDb } from "./helpers.js";

let app: Express;
let isolated: IsolatedDb;
const schedulers: JobScheduler[] = [];

beforeAll(async () => {
    isolated = await connectIsolatedDbWithHandle("health-readiness");
    await JobLeaseModel.init();
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await Promise.all(schedulers.splice(0).map((s) => s.stop()));
    const { jobScheduler } = await import("@shared/jobs/job.scheduler.js");
    await jobScheduler.stop();
    if (mongoose.connection.readyState === mongoose.ConnectionStates.connected) {
        await isolated.cleanup();
    } else {
        await mongoose.disconnect().catch(() => undefined);
    }
});

describe("readiness over HTTP with a real database (M2-T12)", () => {
    it("is not ready before startup completes, even with the database up", async () => {
        expect(isStartupComplete()).toBe(false);

        const res = await request(app).get("/health/ready");

        expect(res.status).toBe(503);
        expect(res.body.success).toBe(false);
        expect(res.body.data.database).toBe("up");
        expect(res.body.data.dependencies.database).toBe("up");
        expect(res.body.data.dependencies.notifications).toBe("not_configured");
    });

    it("keeps liveness at 200 while readiness is still pending", async () => {
        const res = await request(app).get("/health/live");

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ status: "ok" });
    });

    it("becomes ready after startup completes with the scheduler started", async () => {
        const scheduler = new JobScheduler(new JobLeaseStore(), {
            pollMs: 20,
            owner: "health-test",
        });
        schedulers.push(scheduler);
        scheduler.register({
            name: "health-probe-job",
            intervalMs: 60_000,
            run: async () => undefined,
        });
        scheduler.start();
        markStartupComplete();

        try {
            // The global singleton scheduler is untouched by this test; the
            // query reads the singleton, so drive readiness through it too.
            const { jobScheduler } = await import("@shared/jobs/job.scheduler.js");
            if (!jobScheduler.isStarted()) jobScheduler.start();

            const res = await request(app).get("/health/ready");
            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.status).toBe("ok");
            expect(res.body.data.dependencies.scheduler).toBe("healthy");
            expect(res.body.data.dependencies.notifications).toBe("not_configured");

            const alias = await request(app).get("/health");
            expect(alias.status).toBe(200);
        } finally {
            await scheduler.stop();
        }
    });

    it("reports database down while liveness stays 200 after the connection is lost (M2-T13)", async () => {
        // Failure detected: drop the only connection the app uses.
        await mongoose.disconnect();
        expect(mongoose.connection.readyState).not.toBe(mongoose.ConnectionStates.connected);

        const ready = await request(app).get("/health/ready");
        expect(ready.status).toBe(503);
        expect(ready.body.data.database).toBe("down");
        expect(ready.body.data.dependencies.database).toBe("down");
        expect(ready.body.data.status).toBe("degraded");

        const live = await request(app).get("/health/live");
        expect(live.status).toBe(200);
    });

    it("recovers readiness after reconnecting to the same database, no restart (M2-T13)", async () => {
        // Recovery initiated + completed: same process, same isolated DB.
        await isolated.reconnect();
        expect(mongoose.connection.readyState).toBe(mongoose.ConnectionStates.connected);

        // Recovery verified over HTTP.
        const res = await request(app).get("/health/ready");
        expect(res.status).toBe(200);
        expect(res.body.data.database).toBe("up");
        expect(res.body.data.status).toBe("ok");
    });

    it("turns unready again the moment shutdown begins", async () => {
        beginShutdown();
        expect(isShuttingDown()).toBe(true);

        const res = await request(app).get("/health/ready");
        expect(res.status).toBe(503);

        const live = await request(app).get("/health/live");
        expect(live.status).toBe(200);

        const status = await GetHealthStatusQuery.execute();
        expect(status.status).toBe("degraded");
    });

    it("exposes no credentials, connection strings or stack traces", async () => {
        const res = await request(app).get("/health/ready");
        const body = JSON.stringify(res.body);
        expect(body).not.toMatch(/mongodb:\/\/|password|secret|token/i);
        expect(res.body).not.toHaveProperty("stack");
        expect(res.body.error).toBeUndefined();
    });
});
