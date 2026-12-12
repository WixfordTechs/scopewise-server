import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@shared/security/password.service.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { UserLoginAttemptModel } from "@modules/user-auth/models/user-login-attempt.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { userRepository } from "@modules/user-auth/repositories/user.repository.js";
import { connectIsolatedDb } from "./helpers.js";

const staffSecret = "test-bff-secret-0123456789-abcdefghijkl";
const userSecret = "test-user-bff-secret-0123456789-abcdefgh";
const password = "Strong-Pass-1";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;
const ip = (): string => `10.6.0.${++ipCounter}`;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("useraudit");
    await Promise.all([
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserLoginAttemptModel.init(),
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffLoginAttemptModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const staffHeaders = (token?: string) => ({
    "x-staff-bff-key": staffSecret,
    "x-staff-client-ip": ip(),
    ...(token && { authorization: `Bearer ${token}` }),
});

const adminToken = async (role: "admin" | "support"): Promise<string> => {
    const email = `${role}.audit@example.com`;
    await staffRepository.create({
        email,
        name: `${role} person`,
        role,
        status: "active",
        passwordHash: await hashPassword("Admin@123456"),
    });
    const res = await request(app)
        .post("/api/v1/staff/auth/login")
        .set(staffHeaders())
        .send({ email, password: "Admin@123456" });
    return res.body.data.token as string;
};

describe("customer events in the admin audit log", () => {
    it("shows named customer events under the customer category, to admins only", async () => {
        const customer = await userRepository.create({
            email: "audited.customer@example.com",
            name: "Audited Customer",
            status: "active",
            passwordHash: await hashPassword(password),
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
        });
        await UserRoleModel.create({ userId: customer._id, role: "client" });
        const userHeaders = { "x-user-bff-key": userSecret, "x-user-client-ip": ip() };
        await request(app)
            .post("/api/v1/auth/login")
            .set(userHeaders)
            .send({ email: customer.email, password });
        await request(app)
            .post("/api/v1/auth/login")
            .set(userHeaders)
            .send({ email: "ghost@example.com", password });

        const admin = await adminToken("admin");
        const res = await request(app)
            .get("/api/v1/staff/audit?type=customer")
            .set(staffHeaders(admin));
        expect(res.status).toBe(200);

        const items = res.body.data as {
            event: string;
            category: string;
            actor: { name: string | null; email: string | null } | null;
        }[];
        expect(items.every((i) => i.category === "customer")).toBe(true);
        const success = items.find((i) => i.event === "user.login_succeeded");
        expect(success?.actor).toMatchObject({ name: "Audited Customer", email: customer.email });
        const failure = items.find((i) => i.event === "user.login_failed");
        expect(failure?.actor?.email ?? null).toBeNull();
        expect(JSON.stringify(failure)).not.toContain("ghost@example.com");

        const staffOnly = await request(app)
            .get("/api/v1/staff/audit?type=staff")
            .set(staffHeaders(admin));
        expect(
            (staffOnly.body.data as { event: string }[]).some((i) => i.event.startsWith("user.")),
        ).toBe(false);

        const support = await adminToken("support");
        const denied = await request(app)
            .get("/api/v1/staff/audit?type=customer")
            .set(staffHeaders(support));
        expect(denied.status).toBe(403);
    });
});
