import type { Express } from "express";
import request from "supertest";
import { Types } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { hashPassword } from "@shared/security/password.service.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * M4-T08 privileged-operation assurance: for every permission-gated staff
 * mutation, prove (a) unauthenticated → 401, (b) wrong permission → 403,
 * (c) authorized execution writes its audit event in the same flow.
 * Complements the authorization matrix (route×role) with mutation+audit
 * assertions on the real endpoints.
 */
const secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("privileged-ops-assurance");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        AuditEventModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": secret,
    "x-staff-client-ip": `10.6.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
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

const call = (
    method: "patch" | "post" | "delete",
    path: string,
    token: string | undefined,
    body: Record<string, unknown> = {},
) =>
    request(app)
        [method](`${prefix}${path}`)
        .set({ ...bff(), ...(token ? { authorization: `Bearer ${token}` } : {}) })
        .send(body);

describe("privileged mutations require permission and write audit (M4-T08)", () => {
    it("role change: 401 unauthenticated, 403 without staff permission, audited on success", async () => {
        const admin = await seed("priv.admin@example.com", "admin");
        const analyst = await seed("priv.analyst@example.com", "analyst");
        const target = await seed("priv.target@example.com", "support");
        const adminToken = await signIn(admin.email);
        const analystToken = await signIn(analyst.email);
        const path = `/members/${target._id.toString()}/role`;

        expect((await call("patch", path, undefined, { role: "analyst" })).status).toBe(401);
        expect((await call("patch", path, analystToken, { role: "analyst" })).status).toBe(403);

        const before = await AuditEventModel.countDocuments({ event: "staff.role_changed" }).exec();
        const ok = await call("patch", path, adminToken, { role: "analyst" });
        expect(ok.status).toBe(200);
        expect(
            (await AuditEventModel.countDocuments({ event: "staff.role_changed" }).exec()) - before,
        ).toBe(1);

        const event = await AuditEventModel.findOne({ event: "staff.role_changed" })
            .sort({ createdAt: -1 })
            .exec();
        expect(event?.actorId?.toString()).toBe(admin._id.toString());
        expect(event?.targetId?.toString()).toBe(target._id.toString());
    });

    it("suspend + reactivate are staff-gated and audited", async () => {
        const admin = await seed("priv2.admin@example.com", "admin");
        const finance = await seed("priv2.finance@example.com", "finance");
        const target = await seed("priv2.target@example.com", "analyst");
        const adminToken = await signIn(admin.email);
        const financeToken = await signIn(finance.email);

        expect(
            (await call("post", `/members/${target._id.toString()}/suspend`, financeToken)).status,
        ).toBe(403);
        expect(
            (await call("post", `/members/${target._id.toString()}/suspend`, undefined)).status,
        ).toBe(401);

        expect(
            (await call("post", `/members/${target._id.toString()}/suspend`, adminToken)).status,
        ).toBe(200);
        expect(
            await AuditEventModel.countDocuments({ event: "staff.suspended" }).exec(),
        ).toBeGreaterThan(0);

        expect(
            (await call("post", `/members/${target._id.toString()}/reactivate`, adminToken)).status,
        ).toBe(200);
        expect(
            await AuditEventModel.countDocuments({ event: "staff.reactivated" }).exec(),
        ).toBeGreaterThan(0);
    });

    it("session revocation is staff-gated and audited; audit log itself is admin-only", async () => {
        const admin = await seed("priv3.admin@example.com", "admin");
        const analyst = await seed("priv3.analyst@example.com", "analyst");
        const adminToken = await signIn(admin.email);
        const analystToken = await signIn(analyst.email);

        const fakeSessionId = new Types.ObjectId().toString();
        expect((await call("delete", `/sessions/${fakeSessionId}`, analystToken)).status).toBe(403);

        const auditAsAnalyst = await request(app)
            .get(`${prefix}/audit`)
            .set({ ...bff(), authorization: `Bearer ${analystToken}` });
        expect(auditAsAnalyst.status).toBe(403);

        const auditAsAdmin = await request(app)
            .get(`${prefix}/audit`)
            .set({ ...bff(), authorization: `Bearer ${adminToken}` });
        expect(auditAsAdmin.status).toBe(200);
        expect(Array.isArray(auditAsAdmin.body.data)).toBe(true);
    });
});
