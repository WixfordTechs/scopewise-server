import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { hashPassword } from "@shared/security/password.service.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { connectIsolatedDb } from "./helpers.js";

const secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("overview");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": secret,
    "x-staff-client-ip": `10.9.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const seed = async (email: string, role: StaffRole) =>
    staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });

const signIn = async (email: string): Promise<string> => {
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const overview = (token?: string, query = "") =>
    request(app)
        .get(`${prefix}/overview${query}`)
        .set({ ...bff(), ...(token ? { authorization: `Bearer ${token}` } : {}) });

describe("GET /api/v1/staff/overview", () => {
    it("returns the admin skeleton with the default 30-day period", async () => {
        const member = await seed("overview.admin@example.com", "admin");
        const token = await signIn(member.email);

        const res = await overview(token);

        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.statusCode).toBe(200);
        expect(res.body.data.viewer).toMatchObject({
            id: member._id.toString(),
            role: "admin",
        });
        expect(res.body.data.period).toBe(30);
        expect(res.body.data.variant).toBe("admin");
        expect(typeof res.body.data.generatedAt).toBe("string");
        expect(res.body.data.metrics.revenue).toMatchObject({
            status: "pending",
            milestone: "M14",
        });
        expect(res.body.data.metrics.activeProjects).toMatchObject({
            status: "pending",
            milestone: "M10",
        });
        expect(res.body.data.sections.oldestReviews).toMatchObject({
            status: "pending",
            milestone: "M5",
        });
    });

    it("returns the analyst variant for an analyst", async () => {
        const member = await seed("overview.analyst@example.com", "analyst");
        const token = await signIn(member.email);

        const res = await overview(token);

        expect(res.status).toBe(200);
        expect(res.body.data.variant).toBe("analyst");
        expect(res.body.data.viewer.role).toBe("analyst");
    });

    it("accepts exactly the UI periods", async () => {
        const member = await seed("overview.periods@example.com", "admin");
        const token = await signIn(member.email);

        for (const period of [7, 30, 90]) {
            const res = await overview(token, `?period=${period}`);
            expect(res.status).toBe(200);
            expect(res.body.data.period).toBe(period);
        }
    });

    it("rejects an unsupported period with the standard error envelope", async () => {
        const member = await seed("overview.invalid@example.com", "admin");
        const token = await signIn(member.email);

        for (const query of ["?period=14", "?period=abc", "?period=7&extra=1"]) {
            const res = await overview(token, query);
            expect(res.status).toBe(400);
            expect(res.body.success).toBe(false);
            expect(res.body.error.code).toBe("VALIDATION_FAILED");
        }
    });

    it("requires a valid staff session", async () => {
        expect((await overview()).status).toBe(401);
        expect((await overview("not-a-real-token")).status).toBe(401);
    });

    it("forbids roles that do not hold the review permission", async () => {
        for (const role of ["finance", "support"] as const) {
            const member = await seed(`overview.${role}@example.com`, role);
            const token = await signIn(member.email);
            const res = await overview(token);
            expect([role, res.status]).toEqual([role, 403]);
            expect(res.body.error.code).toBe("FORBIDDEN");
        }
    });
});
