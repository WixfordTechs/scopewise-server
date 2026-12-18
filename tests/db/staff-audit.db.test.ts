import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditEventModel, type AuditEventDoc } from "@shared/audit/audit.model.js";
import type { AuditEvent } from "@shared/audit/audit.events.js";
import { auditService } from "@shared/audit/audit.service.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { staffTokenRepository } from "@modules/staff-auth/repositories/staff-token.repository.js";
import { hashPassword } from "@shared/security/password.service.js";
import { StaffInviteExpiryService } from "@modules/staff-auth/services/staff-invite-expiry.job.js";
import { hashToken } from "@shared/security/token.service.js";
import type { StaffRole, StaffStatus } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { connectIsolatedDb } from "./helpers.js";
import { driveOutbox, waitForOutboxMail } from "./outbox-drive.js";

const mail = vi.hoisted(() => ({ sent: [] as { to: string; text: string }[] }));

vi.mock("@utils/mailer.js", () => ({
    mailer: {
        isConfigured: () => true,
        send: (message: { to: string; text: string }) => {
            mail.sent.push(message);
            return Promise.resolve({
                accepted: true,
                messageId: "test-message",
                response: "250 ok",
            });
        },
        verify: () => Promise.resolve(true),
        close: () => Promise.resolve(),
    },
}));

const secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const api = "/api/v1/staff";
const strong = "Brand-New-Pass1";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;
let lastIp = "";

beforeAll(async () => {
    cleanup = await connectIsolatedDb("staffaudit");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        AuditEventModel.init(),
        OutboxModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

beforeEach(async () => {
    mail.sent.length = 0;
    await AuditEventModel.collection.deleteMany({});
});

afterEach(() => {
    vi.restoreAllMocks();
});

afterAll(async () => {
    await cleanup();
});

const bff = () => {
    lastIp = `10.3.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;
    return {
        "x-staff-bff-key": secret,
        "x-staff-client-ip": lastIp,
        "x-staff-user-agent": "AuditTest/1.0",
    };
};

const seed = async (
    email: string,
    overrides: { role?: StaffRole; status?: StaffStatus; password?: boolean } = {},
) =>
    staffRepository.create({
        email,
        name: email.split("@")[0] ?? email,
        role: overrides.role ?? "admin",
        status: overrides.status ?? "active",
        ...(overrides.password !== false && { passwordHash: await hashPassword(password) }),
    });

const signIn = async (email: string, extra: Record<string, string> = {}): Promise<string> => {
    const res = await request(app)
        .post(`${api}/auth/login`)
        .set({ ...bff(), ...extra })
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const call = (
    method: "get" | "post" | "patch" | "delete",
    path: string,
    token: string,
    body?: object,
) =>
    request(app)
        [method](`${api}${path}`)
        .set({ ...bff(), authorization: `Bearer ${token}` })
        .send(body);

const events = (event: AuditEvent): Promise<AuditEventDoc[]> =>
    AuditEventModel.find({ event }).sort({ createdAt: 1 }).lean<AuditEventDoc[]>().exec();

describe("sign-in events", () => {
    it("records success with actor, client details and request id", async () => {
        const staff = await seed("audit.login@example.com");

        await signIn(staff.email, { "x-request-id": "req-login-0001" });

        const [event] = await events("staff.login_succeeded");
        expect(event).toMatchObject({
            actorId: staff._id,
            targetId: staff._id,
            ip: lastIp,
            userAgent: "AuditTest/1.0",
            requestId: "req-login-0001",
        });
        expect(event?.metadata).toHaveProperty("sessionId");
        expect(event?.actorEmail).toBeUndefined();
    });

    it("records failures with the plain email and no actor, never the password", async () => {
        const staff = await seed("audit.fail@example.com");

        await request(app)
            .post(`${api}/auth/login`)
            .set(bff())
            .send({ email: "Audit.Fail@example.com", password: "Wrong-Pass-1" });
        await request(app)
            .post(`${api}/auth/login`)
            .set(bff())
            .send({ email: "nobody@example.com", password: "Wrong-Pass-1" });

        const rows = await events("staff.login_failed");
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatchObject({
            actorEmail: "audit.fail@example.com",
            targetId: staff._id,
            metadata: { reason: "wrong_password" },
        });
        expect(rows[0]?.actorId).toBeUndefined();
        expect(rows[1]).toMatchObject({
            actorEmail: "nobody@example.com",
            metadata: { reason: "unknown_account" },
        });
        expect(rows[1]?.targetId).toBeUndefined();
        expect(JSON.stringify(rows)).not.toContain("Wrong-Pass-1");
    });

    it("does not turn a failed sign-in into a 500 when the audit write fails", async () => {
        await seed("audit.outage@example.com");
        vi.spyOn(auditService, "record").mockRejectedValueOnce(new Error("audit down"));

        const res = await request(app)
            .post(`${api}/auth/login`)
            .set(bff())
            .send({ email: "audit.outage@example.com", password: "Wrong-Pass-1" });

        expect(res.status).toBe(401);
    });

    it("refuses to sign in, creating no session, when the success audit cannot be written", async () => {
        const staff = await seed("audit.atomic.login@example.com");
        vi.spyOn(auditService, "record").mockRejectedValueOnce(new Error("audit down"));

        const res = await request(app)
            .post(`${api}/auth/login`)
            .set(bff())
            .send({ email: staff.email, password });

        expect(res.status).toBe(500);
        expect(await StaffSessionModel.countDocuments({ staffId: staff._id })).toBe(0);
        expect((await staffRepository.findById(staff._id))?.lastLoginAt).toBeUndefined();
    });
});

describe("logout events", () => {
    it("tells self logout, all-device logout and admin revocation apart", async () => {
        const admin = await seed("audit.lo.admin@example.com");
        const other = await seed("audit.lo.other@example.com", { role: "support" });
        const adminToken = await signIn(admin.email);

        const single = await signIn(other.email);
        await call("post", "/auth/logout", single);

        await signIn(other.email);
        const everywhere = await signIn(other.email);
        await call("post", "/auth/logout-all", everywhere);

        await signIn(other.email);
        const listed = (await call("get", "/sessions", adminToken)).body.data as {
            id: string;
            staffEmail: string;
        }[];
        const sessionId = listed.find((s) => s.staffEmail === other.email)!.id;
        await call("delete", `/sessions/${sessionId}`, adminToken);

        expect((await events("staff.logout"))[0]).toMatchObject({
            actorId: other._id,
            targetId: other._id,
        });
        expect((await events("staff.logout_all_devices"))[0]).toMatchObject({
            actorId: other._id,
            metadata: { revokedSessions: 2 },
        });
        expect((await events("staff.session_revoked"))[0]).toMatchObject({
            actorId: admin._id,
            targetId: other._id,
            metadata: { sessionId },
        });
    });
});

describe("invitation and reset events", () => {
    it("records invite, resend, accept and password reset with the right actor", async () => {
        const admin = await seed("audit.inv.admin@example.com");
        const token = await signIn(admin.email);

        const invite = await call("post", "/auth/invitations", token, {
            email: "audit.newhire@example.com",
            role: "finance",
        });
        const id = invite.body.data.id as string;
        await call("post", `/auth/invitations/${id}/resend`, token);
        const link = /token=([\w-]+)/.exec(mail.sent.at(-1)?.text ?? "")?.[1] ?? "";
        const accept = await request(app)
            .post(`${api}/auth/invitations/accept`)
            .set(bff())
            .send({ token: link, name: "New Hire", password: strong, confirmPassword: strong });
        expect(accept.status).toBe(200);

        await request(app)
            .post(`${api}/auth/password/forgot`)
            .set(bff())
            .send({ email: "audit.newhire@example.com" });
        const resetToken = /token=([\w-]+)/.exec(mail.sent.at(-1)?.text ?? "")?.[1] ?? "";
        const reset = await request(app).post(`${api}/auth/password/reset`).set(bff()).send({
            token: resetToken,
            password: "Another-Pass-2",
            confirmPassword: "Another-Pass-2",
        });
        expect(reset.status).toBe(200);

        const hire = new Types.ObjectId(id);
        expect((await events("staff.invite_sent"))[0]).toMatchObject({
            actorId: admin._id,
            targetId: hire,
            metadata: { role: "finance" },
        });
        expect((await events("staff.invite_resent"))[0]).toMatchObject({
            actorId: admin._id,
            targetId: hire,
        });
        expect((await events("staff.invite_accepted"))[0]).toMatchObject({
            actorId: hire,
            targetId: hire,
        });
        expect((await events("staff.password_reset_requested"))[0]?.targetId).toEqual(hire);
        expect((await events("staff.password_reset_completed"))[0]).toMatchObject({
            actorId: hire,
            targetId: hire,
        });
        expect(JSON.stringify(await AuditEventModel.find().lean())).not.toMatch(
            new RegExp(`${link}|${resetToken}|${strong}|Another-Pass-2`),
        );
    });

    it("writes invite_expired once per lapsed, still-pending invitation", async () => {
        const pending = await seed("audit.exp.pending@example.com", {
            role: "analyst",
            status: "invited",
            password: false,
        });
        const accepted = await seed("audit.exp.accepted@example.com");
        const fresh = await seed("audit.exp.fresh@example.com", {
            status: "invited",
            password: false,
        });
        const make = (staffId: Types.ObjectId, ms: number, tokenHash: string) =>
            staffTokenRepository.create({
                staffId,
                purpose: "invite",
                tokenHash,
                expiresAt: new Date(Date.now() + ms),
            });
        await make(pending._id, -60_000, hashToken("a"));
        await make(accepted._id, -60_000, hashToken("b"));
        await make(fresh._id, 3_600_000, hashToken("c"));
        const service = new StaffInviteExpiryService();

        expect(await service.sweep()).toBe(1);
        expect(await service.sweep()).toBe(0);

        const rows = await events("staff.invite_expired");
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ targetId: pending._id, metadata: { role: "analyst" } });
        expect(rows[0]?.actorId).toBeUndefined();
    });
});

describe("staff management events", () => {
    it("records role change, suspend and reactivate with before/after values", async () => {
        const admin = await seed("audit.mg.admin@example.com");
        const target = await seed("audit.mg.target@example.com", { role: "support" });
        const token = await signIn(admin.email);
        await signIn(target.email);
        const id = target._id.toString();

        await call("patch", `/members/${id}/role`, token, { role: "analyst" });
        await call("post", `/members/${id}/suspend`, token);
        await call("post", `/members/${id}/reactivate`, token);

        expect((await events("staff.role_changed"))[0]).toMatchObject({
            actorId: admin._id,
            targetId: target._id,
            metadata: {
                changedFields: ["role"],
                fromRole: "support",
                toRole: "analyst",
                revokedSessions: 1,
            },
        });
        expect((await events("staff.suspended"))[0]?.metadata).toMatchObject({
            fromStatus: "active",
            toStatus: "suspended",
        });
        expect((await events("staff.reactivated"))[0]?.metadata).toMatchObject({
            fromStatus: "suspended",
            toStatus: "active",
        });
    });

    it("rolls the change back when its audit event cannot be written", async () => {
        const admin = await seed("audit.rb.admin@example.com");
        const target = await seed("audit.rb.target@example.com", { role: "support" });
        const token = await signIn(admin.email);
        const targetToken = await signIn(target.email);
        vi.spyOn(auditService, "record").mockRejectedValueOnce(new Error("audit down"));

        const res = await call("patch", `/members/${target._id.toString()}/role`, token, {
            role: "analyst",
        });

        expect(res.status).toBe(500);
        expect((await staffRepository.findById(target._id))?.role).toBe("support");
        expect((await call("get", "/auth/me", targetToken)).status).toBe(200);
        expect(await AuditEventModel.countDocuments({ event: "staff.role_changed" })).toBe(0);
    });

    it("keeps one active admin when two admins demote each other at the same time", async () => {
        await StaffModel.deleteMany({});
        const a = await seed("audit.race.a@example.com");
        const b = await seed("audit.race.b@example.com");
        const tokenA = await signIn(a.email);
        const tokenB = await signIn(b.email);

        const results = await Promise.all([
            call("patch", `/members/${b._id.toString()}/role`, tokenA, { role: "support" }),
            call("patch", `/members/${a._id.toString()}/role`, tokenB, { role: "support" }),
        ]);

        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(await staffRepository.countByStatusAndRole("active", "admin")).toBe(1);
    });
});

describe("audit storage", () => {
    it("rejects updates and deletes", async () => {
        await auditService.record({ event: "staff.logout", actorId: new Types.ObjectId() });
        const [row] = await AuditEventModel.find();

        await expect(
            AuditEventModel.updateOne({ _id: row?._id }, { $set: { event: "staff.suspended" } }),
        ).rejects.toThrow(/append-only/);
        await expect(AuditEventModel.deleteMany({})).rejects.toThrow(/append-only/);
        await expect(AuditEventModel.findByIdAndDelete(row?._id)).rejects.toThrow(/append-only/);
        expect(await AuditEventModel.countDocuments()).toBe(1);
    });

    it("indexes createdAt for time-ordered queries", async () => {
        const indexes = await AuditEventModel.collection.indexes();
        expect(
            indexes.some(
                (index) => JSON.stringify(index.key) === JSON.stringify({ createdAt: -1 }),
            ),
        ).toBe(true);
    });
});
