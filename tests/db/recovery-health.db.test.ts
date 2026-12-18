import type { Express } from "express";
import request from "supertest";
import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserLoginAttemptModel } from "@modules/user-auth/models/user-login-attempt.model.js";
import { userRepository } from "@modules/user-auth/repositories/user.repository.js";
import { userRoleRepository } from "@modules/user-auth/repositories/user-role.repository.js";
import { hashPassword } from "@shared/security/password.service.js";
import { markStartupComplete } from "@shared/lifecycle.js";
import { connectIsolatedDbWithHandle, type IsolatedDb } from "./helpers.js";

/**
 * MongoDB outage and recovery evidence (M2-T12 readiness / M2-T13 recovery).
 *
 * Drives the real Express app against a real replica set:
 *   1. healthy baseline (readiness 200, DB-backed login works),
 *   2. connection dropped -> readiness 503, liveness 200, DB-backed request
 *      fails with the standard safe envelope (no internals),
 *   3. same process reconnects -> readiness 200 again and the identical
 *      DB-backed request succeeds: recovery never required a restart.
 */

const userSecret = "test-user-bff-secret-0123456789-abcdefgh";
const password = "RecoveryPass@123";

let app: Express;
let isolated: IsolatedDb;
let email: string;

beforeAll(async () => {
    isolated = await connectIsolatedDbWithHandle("recovery-health");
    await Promise.all([
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserLoginAttemptModel.init(),
    ]);

    const user = await userRepository.create({
        email: "recovery.customer@example.com",
        name: "Recovery Customer",
        status: "active",
        passwordHash: await hashPassword(password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await userRoleRepository.create({ userId: user._id, role: "client" });
    email = user.email;

    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
    markStartupComplete();

    // The readiness contract requires a started scheduler; the global
    // singleton is started here exactly as the server bootstrap does.
    const { jobScheduler } = await import("@shared/jobs/job.scheduler.js");
    if (!jobScheduler.isStarted()) jobScheduler.start();
});

afterAll(async () => {
    const { jobScheduler } = await import("@shared/jobs/job.scheduler.js");
    await jobScheduler.stop();
    if (mongoose.connection.readyState === mongoose.ConnectionStates.connected) {
        await isolated.cleanup();
    } else {
        await mongoose.disconnect().catch(() => undefined);
    }
});

const login = () =>
    request(app)
        .post("/api/v1/auth/login")
        .set({ "x-user-bff-key": userSecret, "x-user-client-ip": "10.9.0.1" })
        .send({ email, password });

describe("MongoDB outage and recovery (M2-T12/M2-T13)", () => {
    it("is healthy and serves DB-backed requests before the outage", async () => {
        const ready = await request(app).get("/health/ready");
        expect(ready.status).toBe(200);
        expect(ready.body.data.database).toBe("up");

        const signIn = await login();
        expect(signIn.status).toBe(200);
        expect(signIn.body.data.token).toEqual(expect.any(String));
    });

    it("detects the outage: readiness 503, liveness 200, DB request fails safely", async () => {
        // Fail immediately instead of buffering for the default 10s window:
        // the outage must be reported by readiness, not hidden by buffering.
        mongoose.set("bufferCommands", false);
        await mongoose.disconnect();
        try {
            expect(mongoose.connection.readyState).not.toBe(mongoose.ConnectionStates.connected);

            const ready = await request(app).get("/health/ready");
            expect(ready.status).toBe(503);
            expect(ready.body.success).toBe(false);
            expect(ready.body.data.status).toBe("degraded");
            expect(ready.body.data.database).toBe("down");

            const live = await request(app).get("/health/live");
            expect(live.status).toBe(200);

            // A real DB-dependent operation fails with the standard envelope,
            // never with a stack trace, driver message or connection detail.
            const signIn = await login();
            expect(signIn.status).toBeGreaterThanOrEqual(500);
            expect(signIn.status).toBeLessThan(600);
            expect(signIn.body.success).toBe(false);
            expect(signIn.body.error.code).toEqual(expect.any(String));
            const body = JSON.stringify(signIn.body);
            expect(body).not.toMatch(/mongodb:\/\/|MongoServerError|buffering|at .*\.ts:/i);
            expect(signIn.body.error.stack).toBeUndefined();
        } finally {
            mongoose.set("bufferCommands", true);
        }
    });

    it("reports no stale state and recovers after reconnect without a restart", async () => {
        await isolated.reconnect();
        expect(mongoose.connection.readyState).toBe(mongoose.ConnectionStates.connected);

        const ready = await request(app).get("/health/ready");
        expect(ready.status).toBe(200);
        expect(ready.body.data.database).toBe("up");
        expect(ready.body.data.status).toBe("ok");

        // Same process, same app instance: the DB-backed path works again.
        const signIn = await login();
        expect(signIn.status).toBe(200);
    });

    it("keeps liveness independent of the database on every probe", async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const live = await request(app).get("/health/live");
            expect(live.status).toBe(200);
            expect(live.body.data.status).toBe("ok");
            // Liveness never reports dependency state at all.
            expect(live.body.data.dependencies).toBeUndefined();
        }
    });
});
