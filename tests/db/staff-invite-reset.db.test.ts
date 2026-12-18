import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { hashPassword } from "@shared/security/password.service.js";
import { hashToken } from "@shared/security/token.service.js";
import type { StaffRole, StaffStatus } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { connectIsolatedDb } from "./helpers.js";
import { driveOutbox, waitForOutboxMail } from "./outbox-drive.js";

interface Sent {
    to: string;
    subject: string;
    html: string;
    text: string;
}

const mail = vi.hoisted(() => ({
    sent: [] as Sent[],
    configured: true,
    fail: false,
}));

vi.mock("@utils/mailer.js", () => ({
    mailer: {
        isConfigured: () => mail.configured,
        send: (message: Sent) => {
            if (mail.fail) return Promise.reject(new Error("smtp down"));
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
const base = "/api/v1/staff/auth";
const strong = "Brand-New-Pass1";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("staffinvite");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        OutboxModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

beforeEach(() => {
    mail.sent.length = 0;
    mail.configured = true;
    mail.fail = false;
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": secret,
    "x-staff-client-ip": `10.1.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const seedStaff = async (
    email: string,
    overrides: { role?: StaffRole; status?: StaffStatus; name?: string } = {},
) =>
    staffRepository.create({
        email,
        name: overrides.name ?? "Seed Staff",
        role: overrides.role ?? "admin",
        status: overrides.status ?? "active",
        passwordHash: await hashPassword(password),
    });

const post = (path: string, body: object, token?: string) =>
    request(app)
        .post(`${base}${path}`)
        .set({ ...bff(), ...(token && { authorization: `Bearer ${token}` }) })
        .send(body);

const signIn = async (email: string, pass = password) => {
    const res = await post("/login", { email, password: pass });
    return { status: res.status, token: res.body.data?.token as string };
};

const tokenFromMail = (message: Sent | undefined): string => {
    const match = /token=([A-Za-z0-9_-]+)/.exec(message?.text ?? "");
    if (!match?.[1]) throw new Error("no token in email");
    return match[1];
};

const adminToken = async (email = "inviter@example.com") => {
    await seedStaff(email, { name: "Inviter" });
    return (await signIn(email)).token;
};

describe("POST /invitations", () => {
    it("requires a signed-in staff member with the staff permission", async () => {
        await seedStaff("analyst.inviter@example.com", { role: "analyst" });
        const analyst = (await signIn("analyst.inviter@example.com")).token;

        expect(
            (await post("/invitations", { email: "x@example.com", role: "support" })).status,
        ).toBe(401);
        expect(
            (await post("/invitations", { email: "x@example.com", role: "support" }, analyst))
                .status,
        ).toBe(403);
        expect(mail.sent).toHaveLength(0);
    });

    it("creates an invited staff member and emails a one-time link", async () => {
        const token = await adminToken("inviter.ok@example.com");

        const res = await post(
            "/invitations",
            { email: "New.Hire@Example.com", role: "analyst" },
            token,
        );

        expect(res.status).toBe(201);
        expect(res.body.data).toMatchObject({
            email: "new.hire@example.com",
            role: "analyst",
            status: "invited",
            emailDelivered: true,
        });
        expect(mail.sent).toHaveLength(1);
        const [message] = mail.sent;
        expect(message?.to).toBe("new.hire@example.com");
        expect(message?.html).toContain("Your role: Analyst");
        const raw = tokenFromMail(message);
        const stored = await StaffTokenModel.findOne({ tokenHash: hashToken(raw) }).lean();
        expect(stored?.purpose).toBe("invite");
        expect(JSON.stringify(stored)).not.toContain(raw);
        const staff = await staffRepository.findByEmailWithPassword("new.hire@example.com");
        expect(staff?.status).toBe("invited");
        expect(staff?.passwordHash).toBeUndefined();
    });

    it("rejects an existing email and invalid input", async () => {
        const token = await adminToken("inviter.dup@example.com");
        await post("/invitations", { email: "dup.invite@example.com", role: "support" }, token);

        const again = await post(
            "/invitations",
            { email: "dup.invite@example.com", role: "support" },
            token,
        );
        const active = await post(
            "/invitations",
            { email: "inviter.dup@example.com", role: "support" },
            token,
        );
        const badRole = await post(
            "/invitations",
            { email: "ok@example.com", role: "root" },
            token,
        );
        const badEmail = await post("/invitations", { email: "nope", role: "support" }, token);

        expect(again.status).toBe(409);
        expect(again.body.error.message).toMatch(/pending invitation/);
        expect(active.status).toBe(409);
        expect(badRole.status).toBe(400);
        expect(badEmail.status).toBe(400);
    });

    it("still creates the invitation when email delivery fails and says so", async () => {
        const token = await adminToken("inviter.fail@example.com");
        mail.fail = true;

        const res = await post(
            "/invitations",
            { email: "undelivered@example.com", role: "support" },
            token,
        );

        expect(res.status).toBe(201);
        expect(res.body.data.emailDelivered).toBe(false);
        expect(await StaffTokenModel.countDocuments({ purpose: "invite" })).toBeGreaterThan(0);
    });

    it("reports undelivered when SMTP is not configured", async () => {
        const token = await adminToken("inviter.nosmtp@example.com");
        mail.configured = false;

        const res = await post(
            "/invitations",
            { email: "nosmtp@example.com", role: "support" },
            token,
        );

        expect(res.status).toBe(201);
        expect(res.body.data.emailDelivered).toBe(false);
    });
});

describe("resend, inspect and accept", () => {
    const invite = async (email: string, adminEmail: string, role: StaffRole = "finance") => {
        const admin = await adminToken(adminEmail);
        await post("/invitations", { email, role }, admin);
        return { admin, rawToken: tokenFromMail(mail.sent.at(-1)) };
    };

    it("resend issues a fresh link and kills the old one", async () => {
        const { admin, rawToken: first } = await invite(
            "resend@example.com",
            "admin.resend@example.com",
        );
        const staff = await staffRepository.findByEmail("resend@example.com");

        const res = await post(`/invitations/${String(staff?._id)}/resend`, {}, admin);

        expect(res.status).toBe(200);
        const second = tokenFromMail(mail.sent.at(-1));
        expect(second).not.toBe(first);
        expect((await post("/invitations/inspect", { token: first })).status).toBe(400);
        expect((await post("/invitations/inspect", { token: second })).status).toBe(200);
    });

    it("resend refuses active staff, unknown ids and malformed ids", async () => {
        const admin = await adminToken("admin.resend2@example.com");
        const active = await staffRepository.findByEmail("admin.resend2@example.com");

        expect((await post(`/invitations/${String(active?._id)}/resend`, {}, admin)).status).toBe(
            409,
        );
        expect(
            (await post(`/invitations/${new Types.ObjectId().toString()}/resend`, {}, admin))
                .status,
        ).toBe(404);
        expect((await post("/invitations/not-an-id/resend", {}, admin)).status).toBe(400);
    });

    it("inspect shows the invited email and role, and rejects garbage", async () => {
        const { rawToken } = await invite(
            "inspect@example.com",
            "admin.inspect@example.com",
            "support",
        );

        const ok = await post("/invitations/inspect", { token: rawToken });
        const bad = await post("/invitations/inspect", { token: "x".repeat(43) });

        expect(ok.body.data).toEqual({ email: "inspect@example.com", role: "support" });
        expect(bad.status).toBe(400);
        expect(bad.body.error.code).toBe("INVALID_TOKEN");
    });

    it("accept activates the account, then the new password signs in", async () => {
        const { rawToken } = await invite("accept@example.com", "admin.accept@example.com");

        const res = await post("/invitations/accept", {
            token: rawToken,
            name: "Nusrat Jahan",
            password: strong,
            confirmPassword: strong,
        });

        expect(res.status).toBe(200);
        const staff = await staffRepository.findByEmail("accept@example.com");
        expect(staff).toMatchObject({ status: "active", name: "Nusrat Jahan", role: "finance" });
        expect((await signIn("accept@example.com", strong)).status).toBe(200);
    });

    it("accept is single-use", async () => {
        const { rawToken } = await invite("single@example.com", "admin.single@example.com");
        const body = {
            token: rawToken,
            name: "Single Use",
            password: strong,
            confirmPassword: strong,
        };

        expect((await post("/invitations/accept", body)).status).toBe(200);
        const replay = await post("/invitations/accept", {
            ...body,
            password: "Other-Pass-123",
            confirmPassword: "Other-Pass-123",
        });

        expect(replay.status).toBe(400);
        expect((await signIn("single@example.com", strong)).status).toBe(200);
    });

    it("accept rejects a weak or mismatched password without consuming the token", async () => {
        const { rawToken } = await invite("weak@example.com", "admin.weak@example.com");

        const weak = await post("/invitations/accept", {
            token: rawToken,
            name: "Weak Pass",
            password: "short",
            confirmPassword: "short",
        });
        const mismatch = await post("/invitations/accept", {
            token: rawToken,
            name: "Mismatch",
            password: strong,
            confirmPassword: `${strong}x`,
        });

        expect(weak.status).toBe(400);
        expect(weak.body.error.errors.map((e: { field: string }) => e.field)).toContain("password");
        expect(mismatch.body.error.errors).toEqual([
            { field: "confirmPassword", message: "Passwords do not match." },
        ]);
        expect((await post("/invitations/inspect", { token: rawToken })).status).toBe(200);
    });

    it("accept fails for an expired token and for staff suspended after being invited", async () => {
        const expired = await invite("expired@example.com", "admin.expired@example.com");
        await StaffTokenModel.updateOne(
            { tokenHash: hashToken(expired.rawToken) },
            { $set: { expiresAt: new Date(Date.now() - 1_000) } },
        );
        const suspended = await invite("suspended.invite@example.com", "admin.susp@example.com");
        await staffRepository.updateMany(
            { email: "suspended.invite@example.com" },
            { $set: { status: "suspended" } },
        );
        const body = { name: "Late Comer", password: strong, confirmPassword: strong };

        expect(
            (await post("/invitations/accept", { ...body, token: expired.rawToken })).status,
        ).toBe(400);
        expect(
            (await post("/invitations/accept", { ...body, token: suspended.rawToken })).status,
        ).toBe(400);
    });

    it("lets only one concurrent accept win", async () => {
        const { rawToken } = await invite("race.accept@example.com", "admin.race@example.com");
        const body = {
            token: rawToken,
            name: "Race Winner",
            password: strong,
            confirmPassword: strong,
        };

        const results = await Promise.all(
            Array.from({ length: 5 }, () => post("/invitations/accept", body)),
        );

        expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    });
});

describe("password reset", () => {
    it("answers identically for unknown, invited and suspended accounts, and sends nothing", async () => {
        await seedStaff("reset.suspended@example.com", { status: "suspended" });
        await seedStaff("reset.invited@example.com", { status: "invited" });

        const responses = await Promise.all(
            ["ghost@example.com", "reset.suspended@example.com", "reset.invited@example.com"].map(
                (email) => post("/password/forgot", { email }),
            ),
        );

        for (const res of responses) {
            expect(res.status).toBe(202);
            expect(res.body.message).toBe(responses[0]?.body.message);
        }
        expect(mail.sent).toHaveLength(0);
    });

    it("emails an active member a link that resets the password and ends every session", async () => {
        await seedStaff("reset.ok@example.com");
        const session = (await signIn("reset.ok@example.com")).token;

        expect((await post("/password/forgot", { email: "Reset.OK@example.com" })).status).toBe(
            202,
        );
        await vi.waitFor(() => expect(mail.sent).toHaveLength(1));
        const raw = tokenFromMail(mail.sent[0]);
        expect(mail.sent[0]?.subject).toBe("Reset your ScopeWise password");

        const res = await post("/password/reset", {
            token: raw,
            password: strong,
            confirmPassword: strong,
        });

        expect(res.status).toBe(200);
        expect((await signIn("reset.ok@example.com", password)).status).toBe(401);
        expect((await signIn("reset.ok@example.com", strong)).status).toBe(200);
        const me = await request(app)
            .get(`${base}/me`)
            .set({ ...bff(), authorization: `Bearer ${session}` });
        expect(me.status).toBe(401);
    });

    it("sends at most one email per cooldown window", async () => {
        await seedStaff("reset.cooldown@example.com");

        await post("/password/forgot", { email: "reset.cooldown@example.com" });
        await post("/password/forgot", { email: "reset.cooldown@example.com" });
        await vi.waitFor(() => expect(mail.sent.length).toBeGreaterThan(0));

        expect(mail.sent).toHaveLength(1);
    });

    it("rejects a used, expired, unknown or weak reset", async () => {
        await seedStaff("reset.bad@example.com");
        await post("/password/forgot", { email: "reset.bad@example.com" });
        await vi.waitFor(() => expect(mail.sent).toHaveLength(1));
        const raw = tokenFromMail(mail.sent[0]);

        const weak = await post("/password/reset", {
            token: raw,
            password: "weak",
            confirmPassword: "weak",
        });
        expect(weak.status).toBe(400);
        expect(
            (
                await post("/password/reset", {
                    token: raw,
                    password: strong,
                    confirmPassword: strong,
                })
            ).status,
        ).toBe(200);
        const replay = await post("/password/reset", {
            token: raw,
            password: "Another-Pass-1",
            confirmPassword: "Another-Pass-1",
        });
        const unknown = await post("/password/reset", {
            token: "z".repeat(43),
            password: strong,
            confirmPassword: strong,
        });

        expect(replay.status).toBe(400);
        expect(replay.body.error.code).toBe("INVALID_TOKEN");
        expect(unknown.status).toBe(400);
    });

    it("clears the sign-in delay so the member can use the new password straight away", async () => {
        await seedStaff("reset.throttle@example.com");
        for (let i = 0; i < 3; i += 1) await signIn("reset.throttle@example.com", "Wrong-Pass-123");
        expect((await signIn("reset.throttle@example.com")).status).toBe(429);
        await post("/password/forgot", { email: "reset.throttle@example.com" });
        await vi.waitFor(() => expect(mail.sent).toHaveLength(1));

        await post("/password/reset", {
            token: tokenFromMail(mail.sent[0]),
            password: strong,
            confirmPassword: strong,
        });

        expect((await signIn("reset.throttle@example.com", strong)).status).toBe(200);
    });

    it("does not let a reset link work after the account is suspended", async () => {
        const staff = await seedStaff("reset.suspend@example.com");
        await post("/password/forgot", { email: "reset.suspend@example.com" });
        await vi.waitFor(() => expect(mail.sent).toHaveLength(1));
        await staffRepository.updateById(staff._id, { $set: { status: "suspended" } });

        const res = await post("/password/reset", {
            token: tokenFromMail(mail.sent[0]),
            password: strong,
            confirmPassword: strong,
        });

        expect(res.status).toBe(400);
    });
});
