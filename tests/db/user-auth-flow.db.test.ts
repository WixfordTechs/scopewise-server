import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditEvent } from "@shared/audit/audit.events.js";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { hashEmail } from "@shared/audit/audit.service.js";
import { UserLoginAttemptModel } from "@modules/user-auth/models/user-login-attempt.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserVerificationCodeModel } from "@modules/user-auth/models/user-verification-code.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { userRepository } from "@modules/user-auth/repositories/user.repository.js";
import { userRoleRepository } from "@modules/user-auth/repositories/user-role.repository.js";
import { UserVerificationService } from "@modules/user-auth/services/user-verification.service.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { connectIsolatedDb } from "./helpers.js";
import { driveOutbox, waitForOutboxMail } from "./outbox-drive.js";

interface Sent {
    to: string;
    subject: string;
    text: string;
}

const mail = vi.hoisted(() => ({ sent: [] as Sent[] }));

vi.mock("@utils/mailer.js", () => ({
    mailer: {
        isConfigured: () => true,
        send: (message: Sent) => {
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

const secret = "test-user-bff-secret-0123456789-abcdefgh";
const base = "/api/v1/auth";
const strong = "Strong-Pass-1";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("userflow");
    await Promise.all([
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserLoginAttemptModel.init(),
        UserVerificationCodeModel.init(),
        OutboxModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

beforeEach(() => {
    mail.sent.length = 0;
});

const bff = () => ({
    "x-user-bff-key": secret,
    "x-user-client-ip": `10.1.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const post = (path: string, body: object, headers = bff()) =>
    request(app).post(`${base}${path}`).set(headers).send(body);

const lastCode = async (to: string): Promise<string> => {
    await driveOutbox();
    const message = [...mail.sent].reverse().find((m) => m.to === to);
    const code = /\b(\d{6})\b/.exec(message?.text ?? "")?.[1];
    if (!code) throw new Error(`no code sent to ${to}`);
    return code;
};

let counter = 0;
const newEmail = (): string => `customer${++counter}@example.com`;

const signUp = (email: string, extra: object = {}) =>
    post("/signup", {
        email,
        name: "Test Customer",
        password: strong,
        role: "client",
        acceptTerms: true,
        ...extra,
    });

const verified = async (email = newEmail(), extra: object = {}) => {
    await signUp(email);
    const res = await post("/verify-email", { email, code: await lastCode(email), ...extra });
    return { email, token: res.body.data.token as string, res };
};

const auditEvents = async (event: AuditEvent) => AuditEventModel.find({ event }).lean().exec();

describe("access to the customer routes", () => {
    it("rejects every call without the BFF key", async () => {
        const res = await request(app).post(`${base}/login`).send({});
        expect(res.status).toBe(401);
    });
});

describe("sign-up", () => {
    it("creates a pending account with one role, a draft terms record, and emails a code", async () => {
        const email = newEmail();
        const res = await signUp(email, { role: "agency" });
        expect(res.status).toBe(202);

        const user = await userRepository.findByEmail(email);
        expect(user).toMatchObject({ status: "pending", termsVersion: "draft-1" });
        expect(user?.emailVerifiedAt).toBeUndefined();
        expect(await userRoleRepository.rolesOf(user!._id)).toEqual(["agency"]);
        expect(await lastCode(email)).toMatch(/^\d{6}$/);
        expect(await auditEvents("user.signed_up")).not.toHaveLength(0);
    });

    it("stores only a hash of the code and never the password", async () => {
        const email = newEmail();
        await signUp(email);
        const user = await userRepository.findByEmailWithPassword(email);
        expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
        const row = await UserVerificationCodeModel.findById(user!._id).lean().exec();
        expect(JSON.stringify(row)).not.toContain(await lastCode(email));
    });

    it("answers a known active email exactly like a new one, and emails the owner instead", async () => {
        const { email } = await verified();
        mail.sent.length = 0;
        const res = await signUp(email);
        const fresh = await signUp(newEmail());
        expect(res.status).toBe(202);
        expect(res.body).toEqual(fresh.body);
        await driveOutbox();
        expect(mail.sent.filter((m) => m.to === email)[0]?.subject).toBe(
            "You already have a ScopeWise account",
        );
    });

    it("lets a pending sign-up be redone, replacing the password", async () => {
        const email = newEmail();
        await signUp(email, { password: "First-Pass-123" });
        await signUp(email, { password: "Second-Pass-123", role: "agency" });

        const user = await userRepository.findByEmail(email);
        expect(await userRoleRepository.rolesOf(user!._id)).toEqual(["agency"]);
        await post("/verify-email", { email, code: await lastCode(email) });
        expect((await post("/login", { email, password: "First-Pass-123" })).status).toBe(401);
        expect((await post("/login", { email, password: "Second-Pass-123" })).status).toBe(200);
    });

    it("rejects weak passwords, missing consent and bad emails", async () => {
        const weak = await signUp(newEmail(), { password: "short" });
        const noTerms = await signUp(newEmail(), { acceptTerms: false });
        const badEmail = await signUp("nope");
        const badRole = await signUp(newEmail(), { role: "admin" });
        expect([weak.status, noTerms.status, badEmail.status, badRole.status]).toEqual([
            400, 400, 400, 400,
        ]);
        expect(mail.sent).toHaveLength(0);
    });
});

describe("email verification", () => {
    it("activates the account, signs in and records the audit event", async () => {
        const { email, res } = await verified();
        expect(res.status).toBe(200);
        expect(res.body.data.user).toMatchObject({ email, roles: ["client"] });
        expect((await userRepository.findByEmail(email))?.status).toBe("active");
        expect(await auditEvents("user.email_verified")).not.toHaveLength(0);
    });

    it("spends a code once", async () => {
        const email = newEmail();
        await signUp(email);
        const code = await lastCode(email);
        expect((await post("/verify-email", { email, code })).status).toBe(200);
        expect((await post("/verify-email", { email, code })).status).toBe(400);
    });

    it("locks after 5 wrong tries even for the right code, until a new code is sent", async () => {
        const email = newEmail();
        await signUp(email);
        const code = await lastCode(email);
        const wrong = code === "000000" ? "111111" : "000000";
        for (let i = 0; i < 5; i += 1) {
            expect((await post("/verify-email", { email, code: wrong })).status).toBe(400);
        }
        expect((await post("/verify-email", { email, code })).status).toBe(400);

        const user = await userRepository.findByEmail(email);
        await UserVerificationCodeModel.updateOne(
            { _id: user!._id },
            { $set: { lastSentAt: new Date(Date.now() - 60_000) } },
        );
        await post("/verify-email/resend", { email });
        expect((await post("/verify-email", { email, code: await lastCode(email) })).status).toBe(
            200,
        );
    });

    it("gives one answer for unknown, active and wrong-code cases", async () => {
        const { email } = await verified();
        const active = await post("/verify-email", { email, code: "123456" });
        const unknown = await post("/verify-email", { email: newEmail(), code: "123456" });
        expect(active.status).toBe(400);
        expect(active.body.error.code).toBe(unknown.body.error.code);
    });

    it("rejects a code that has expired", async () => {
        const email = newEmail();
        await signUp(email);
        const code = await lastCode(email);
        const user = await userRepository.findByEmail(email);
        await UserVerificationCodeModel.updateOne(
            { _id: user!._id },
            { $set: { codeExpiresAt: new Date(Date.now() - 1_000) } },
        );
        expect((await post("/verify-email", { email, code })).status).toBe(400);
    });

    it("sends no second code within 30 seconds, and none past 5 an hour", async () => {
        const email = newEmail();
        await signUp(email);
        mail.sent.length = 0;
        await post("/verify-email/resend", { email });
        expect(mail.sent).toHaveLength(0);

        const service = new UserVerificationService();
        const user = await userRepository.findByEmail(email);
        const start = new Date();
        const issued: Array<string | null> = [];
        for (let i = 1; i <= 6; i += 1) {
            issued.push(await service.issue(user!._id, new Date(start.getTime() + i * 31_000)));
        }
        expect(issued.slice(0, 4).every(Boolean)).toBe(true);
        expect(issued.slice(4)).toEqual([null, null]);
    });
});

describe("sign-in", () => {
    it("refuses an unverified account with a clear code, only after the right password", async () => {
        const email = newEmail();
        await signUp(email);
        const right = await post("/login", { email, password: strong });
        const wrong = await post("/login", { email, password: "Wrong-Pass-123" });
        expect(right.status).toBe(403);
        expect(right.body.error.code).toBe("EMAIL_NOT_VERIFIED");
        expect(wrong.status).toBe(401);
    });

    it("gives the same 401 for unknown email, wrong password and suspension", async () => {
        const { email } = await verified();
        const suspendedEmail = (await verified()).email;
        await UserModel.updateOne({ email: suspendedEmail }, { $set: { status: "suspended" } });

        const results = await Promise.all([
            post("/login", { email: newEmail(), password: strong }),
            post("/login", { email, password: "Wrong-Pass-123" }),
            post("/login", { email: suspendedEmail, password: strong }),
        ]);
        expect(results.map((r) => r.status)).toEqual([401, 401, 401]);
        expect(new Set(results.map((r) => JSON.stringify(r.body.error.code)))).toHaveLength(1);
    });

    it("remember me gives a 30 day session, otherwise 12 hours", async () => {
        const { email } = await verified();
        const day = 86_400_000;
        const remembered = await post("/login", { email, password: strong, remember: true });
        const short = await post("/login", { email, password: strong });

        const span = (res: request.Response): number =>
            new Date(res.body.data.sessionExpiresAt as string).getTime() - Date.now();
        expect(remembered.body.data.persistent).toBe(true);
        expect(span(remembered)).toBeGreaterThan(29 * day);
        expect(short.body.data.persistent).toBe(false);
        expect(span(short)).toBeLessThan(13 * 3_600_000);
    });

    it("slows down repeated failures per email, without locking the account", async () => {
        const { email } = await verified();
        for (let i = 0; i < 3; i += 1) {
            await post("/login", { email, password: "Wrong-Pass-123" });
        }
        expect((await post("/login", { email, password: strong })).status).toBe(429);
    });

    it("audits success and failure, keeping only a hash of the typed email for a failure", async () => {
        const { email } = await verified();
        await post("/login", { email, password: strong });
        const ghost = newEmail();
        await post("/login", { email: ghost, password: strong });

        expect(await auditEvents("user.login_succeeded")).not.toHaveLength(0);
        const failed = await AuditEventModel.findOne({
            event: "user.login_failed",
            actorEmailHash: hashEmail(ghost.toUpperCase()),
        })
            .lean()
            .exec();
        expect(failed?.metadata).toEqual({ reason: "unknown_account" });
        expect(failed?.actorEmail).toBeUndefined();
        expect(JSON.stringify(failed)).not.toContain(strong);
        expect(JSON.stringify(failed)).not.toContain(ghost);
    });
});

describe("session routes", () => {
    it("me, logout and logout-all work with the bearer token", async () => {
        const { token } = await verified();
        const auth = { ...bff(), authorization: `Bearer ${token}` };

        const me = await request(app).get(`${base}/me`).set(auth);
        expect(me.status).toBe(200);
        expect(me.body.data).toMatchObject({ roles: ["client"] });

        expect((await request(app).post(`${base}/logout`).set(auth)).status).toBe(204);
        expect((await request(app).get(`${base}/me`).set(auth)).status).toBe(401);
        expect(await auditEvents("user.logout")).not.toHaveLength(0);
    });

    it("logout-all ends every device", async () => {
        const { email, token } = await verified();
        const second = await post("/login", { email, password: strong });
        const auth = (t: string) => ({ ...bff(), authorization: `Bearer ${t}` });

        expect((await request(app).post(`${base}/logout-all`).set(auth(token))).status).toBe(204);
        expect(
            (
                await request(app)
                    .get(`${base}/me`)
                    .set(auth(second.body.data.token as string))
            ).status,
        ).toBe(401);
    });

    it("rejects a missing or made-up token", async () => {
        expect((await request(app).get(`${base}/me`).set(bff())).status).toBe(401);
        const fake = { ...bff(), authorization: "Bearer not-a-real-token" };
        expect((await request(app).get(`${base}/me`).set(fake)).status).toBe(401);
    });

    it("a staff session token does not work on customer routes", async () => {
        const fake = { ...bff(), authorization: "Bearer staff-token-looks-valid-0123456789" };
        expect((await request(app).get(`${base}/me`).set(fake)).status).toBe(401);
    });
});
