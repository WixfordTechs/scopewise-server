import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { UserLoginAttemptModel } from "@modules/user-auth/models/user-login-attempt.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserTokenModel } from "@modules/user-auth/models/user-token.model.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import { UserVerificationCodeModel } from "@modules/user-auth/models/user-verification-code.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { connectIsolatedDb } from "./helpers.js";

const staffSecret = "test-bff-secret-0123456789-abcdefghijkl";
const userSecret = "test-user-bff-secret-0123456789-abcdefgh";
const password = "Admin@123456";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("observability-auth");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserTokenModel.init(),
        UserLoginAttemptModel.init(),
        UserVerificationCodeModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const metricValue = async (name: string, labels: Record<string, string>): Promise<number> => {
    const text = await MetricsRegistry.get().render();
    const wanted = Object.entries(labels)
        .map(([key, value]) => `${key}="${value}"`)
        .sort()
        .join(",");
    for (const line of text.split("\n")) {
        if (line.startsWith(`${name}{`) && wanted.split(",").every((part) => line.includes(part))) {
            return Number(line.trim().split(/\s+/).pop());
        }
    }
    return 0;
};

const nextIp = (): string => `10.7.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;

const staffBff = () => ({
    "x-staff-bff-key": staffSecret,
    "x-staff-client-ip": nextIp(),
});

const seedStaff = async (email: string, role: StaffRole) =>
    staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });

const seedUser = async (email: string): Promise<UserDoc> =>
    UserModel.create({
        email,
        name: "Obs User",
        status: "active",
        passwordHash: await hashPassword(password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });

describe("auth failure metrics over HTTP (M2-T10)", () => {
    it("counts staff missing/invalid token, forbidden, bff and credential failures once each", async () => {
        const admin = await seedStaff("obs.admin@example.com", "admin");
        const support = await seedStaff("obs.support@example.com", "support");

        const read = async (reason: string) =>
            metricValue("auth_failures_total", { audience: "staff", reason });

        const before = {
            missing: await read("missing_token"),
            invalid: await read("invalid_token"),
            forbidden: await read("forbidden"),
            bff: await read("bff_auth"),
            creds: await read("invalid_credentials"),
        };

        // 1) missing token (valid BFF key, no session)
        const noToken = await request(app).get("/api/v1/staff/overview").set(staffBff());
        expect(noToken.status).toBe(401);

        // 2) invalid token
        const badToken = await request(app)
            .get("/api/v1/staff/overview")
            .set({ ...staffBff(), authorization: "Bearer not-a-real-token" });
        expect(badToken.status).toBe(401);

        // successful sign-in must NOT count as failure
        const signIn = await request(app)
            .post("/api/v1/staff/auth/login")
            .set(staffBff())
            .send({ email: admin.email, password });
        expect(signIn.status).toBe(200);
        const adminToken = signIn.body.data.token as string;

        // 3) wrong credentials
        const wrong = await request(app)
            .post("/api/v1/staff/auth/login")
            .set({ ...staffBff(), "x-staff-client-ip": nextIp() })
            .send({ email: admin.email, password: "WrongPass@123" });
        expect(wrong.status).toBe(401);

        // 4) forbidden: support lacks the review permission for overview
        const supportSignIn = await request(app)
            .post("/api/v1/staff/auth/login")
            .set(staffBff())
            .send({ email: support.email, password });
        expect(supportSignIn.status).toBe(200);
        const forbidden = await request(app)
            .get("/api/v1/staff/overview")
            .set({ ...staffBff(), authorization: `Bearer ${supportSignIn.body.data.token}` });
        expect(forbidden.status).toBe(403);

        // 5) wrong BFF key
        const wrongBff = await request(app).get("/api/v1/staff/overview").set({
            "x-staff-bff-key": "wrong-secret-wrong-secret-wrong-secret",
            "x-staff-client-ip": nextIp(),
        });
        expect(wrongBff.status).toBe(401);

        expect((await read("missing_token")) - before.missing).toBe(1);
        expect((await read("invalid_token")) - before.invalid).toBe(1);
        expect((await read("invalid_credentials")) - before.creds).toBe(1);
        expect((await read("forbidden")) - before.forbidden).toBe(1);
        expect((await read("bff_auth")) - before.bff).toBe(1);
        expect(adminToken).toBeTruthy();
    });

    it("counts customer (user) failures in the user audience", async () => {
        await seedUser("obs.customer@example.com");

        const read = async (reason: string) =>
            metricValue("auth_failures_total", { audience: "user", reason });
        const beforeMissing = await read("missing_token");
        const beforeCreds = await read("invalid_credentials");
        const beforeBff = await read("bff_auth");

        const userBff = () => ({
            "x-user-bff-key": userSecret,
            "x-user-client-ip": "10.7.9.9",
        });

        // missing token on a protected customer route
        const noToken = await request(app).get("/api/v1/auth/me").set(userBff());
        expect(noToken.status).toBe(401);

        // wrong credentials
        const wrong = await request(app)
            .post("/api/v1/auth/login")
            .set(userBff())
            .send({ email: "obs.customer@example.com", password: "WrongPass@123" });
        expect(wrong.status).toBe(401);

        // wrong BFF key
        const wrongBff = await request(app).get("/api/v1/auth/me").set({
            "x-user-bff-key": "nope-nope-nope-nope-nope-nope-nope",
            "x-user-client-ip": "10.7.9.10",
        });
        expect(wrongBff.status).toBe(401);

        expect((await read("missing_token")) - beforeMissing).toBe(1);
        expect((await read("invalid_credentials")) - beforeCreds).toBe(1);
        expect((await read("bff_auth")) - beforeBff).toBe(1);
    });
});
