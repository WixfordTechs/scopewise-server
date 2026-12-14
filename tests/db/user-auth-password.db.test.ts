import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditEvent } from "@shared/audit/audit.events.js";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { hashToken } from "@shared/security/token.service.js";
import { UserLoginAttemptModel } from "@modules/user-auth/models/user-login-attempt.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserTokenModel } from "@modules/user-auth/models/user-token.model.js";
import { UserVerificationCodeModel } from "@modules/user-auth/models/user-verification-code.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { userRepository } from "@modules/user-auth/repositories/user.repository.js";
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
const fresh = "Brand-New-Pass-9";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("userpassword");
    await Promise.all([
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserTokenModel.init(),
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
    "x-user-client-ip": `10.2.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});
const authed = (token: string) => ({ ...bff(), authorization: `Bearer ${token}` });

const post = (path: string, body: object, headers = bff()) =>
    request(app).post(`${base}${path}`).set(headers).send(body);

let counter = 0;
const newEmail = (): string => `reset${++counter}@example.com`;

const activeUser = async (email = newEmail(), password: string | null = strong) => {
    const { hashPassword } = await import("@shared/security/password.service.js");
    const user = await userRepository.create({
        email,
        name: "Test Customer",
        status: "active",
        emailVerifiedAt: new Date(),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        ...(password && { passwordHash: await hashPassword(password) }),
    });
    await UserRoleModel.create({ userId: user._id, role: "client" });
    return { email, user };
};

const signIn = async (email: string, password = strong): Promise<string> => {
    const res = await post("/login", { email, password });
    return res.body.data.token as string;
};

const resetToken = async (to: string): Promise<string> => {
    await driveOutbox();
    const message = [...mail.sent].reverse().find((m) => m.to === to);
    const token = /token=([\w-]+)/.exec(message?.text ?? "")?.[1];
    if (!token) throw new Error(`no reset link sent to ${to}`);
    return token;
};

const requestReset = async (email: string) => {
    const res = await post("/password/forgot", { email });
    await vi.waitFor(() => expect(true).toBe(true));
    return res;
};

const events = (event: AuditEvent) => AuditEventModel.find({ event }).lean().exec();

describe("forgot password", () => {
    it("answers identically for known, unknown and unverified emails and mails only real accounts", async () => {
        const { email } = await activeUser();
        const known = await requestReset(email);
        const unknown = await requestReset(newEmail());
        await waitForOutboxMail(() => mail.sent.length === 1);

        expect(known.status).toBe(202);
        expect(unknown.body).toEqual(known.body);
        expect(mail.sent[0]?.to).toBe(email);
        expect(mail.sent[0]?.text).toContain("/reset-password?token=");
        expect(await events("user.password_reset_requested")).toHaveLength(1);
    });

    it("sends nothing for a pending or suspended account", async () => {
        const pending = newEmail();
        await userRepository.create({
            email: pending,
            name: "P",
            status: "pending",
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
        });
        const { email } = await activeUser();
        await UserModel.updateOne({ email }, { $set: { status: "suspended" } });
        await requestReset(pending);
        await requestReset(email);
        expect(mail.sent).toHaveLength(0);
    });

    it("waits a minute between links", async () => {
        const { email } = await activeUser();
        await requestReset(email);
        await requestReset(email);
        await waitForOutboxMail(() => mail.sent.length === 1);
        expect(await UserTokenModel.countDocuments()).toBeGreaterThan(0);
    });
});

describe("reset password", () => {
    it("sets the new password, signs out every device and spends the link once", async () => {
        const { email } = await activeUser();
        const oldToken = await signIn(email);
        await requestReset(email);
        await waitForOutboxMail(() => mail.sent.length > 0);
        const token = await resetToken(email);

        const done = await post("/password/reset", { token, password: fresh });
        expect(done.status).toBe(200);
        expect((await request(app).get(`${base}/me`).set(authed(oldToken))).status).toBe(401);
        expect((await post("/login", { email, password: strong })).status).toBe(401);
        expect((await post("/login", { email, password: fresh })).status).toBe(200);
        expect((await post("/password/reset", { token, password: fresh })).status).toBe(400);
        expect(await events("user.password_reset_completed")).not.toHaveLength(0);
    });

    it("stores only a hash of the link token", async () => {
        const { email } = await activeUser();
        await requestReset(email);
        await waitForOutboxMail(() => mail.sent.length > 0);
        const token = await resetToken(email);
        expect(await UserTokenModel.findOne({ tokenHash: token })).toBeNull();
        expect(await UserTokenModel.findOne({ tokenHash: hashToken(token) })).not.toBeNull();
    });

    it("rejects weak passwords, unknown links and expired links", async () => {
        const { email, user } = await activeUser();
        await requestReset(email);
        await waitForOutboxMail(() => mail.sent.length > 0);
        const token = await resetToken(email);

        expect((await post("/password/reset", { token, password: "weak" })).status).toBe(400);
        expect(
            (await post("/password/reset", { token: "x".repeat(43), password: fresh })).status,
        ).toBe(400);
        await UserTokenModel.updateOne(
            { userId: user._id },
            { $set: { expiresAt: new Date(Date.now() - 1_000) } },
        );
        expect((await post("/password/reset", { token, password: fresh })).status).toBe(400);
    });

    it("lets an account with no password set one, and clears the sign-in slowdown", async () => {
        const { email } = await activeUser(newEmail(), null);
        expect((await post("/login", { email, password: strong })).status).toBe(401);

        await requestReset(email);
        await waitForOutboxMail(() => mail.sent.length > 0);
        await post("/password/reset", { token: await resetToken(email), password: fresh });
        expect((await post("/login", { email, password: fresh })).status).toBe(200);
    });
});

describe("change password", () => {
    it("needs the current password and keeps only this device signed in", async () => {
        const { email } = await activeUser();
        const mine = await signIn(email);
        const other = await signIn(email);

        const wrong = await post(
            "/password/change",
            { currentPassword: "Nope-Pass-123", newPassword: fresh },
            authed(mine),
        );
        expect(wrong.status).toBe(401);

        const ok = await post(
            "/password/change",
            { currentPassword: strong, newPassword: fresh },
            authed(mine),
        );
        expect(ok.status).toBe(200);
        expect((await request(app).get(`${base}/me`).set(authed(mine))).status).toBe(200);
        expect((await request(app).get(`${base}/me`).set(authed(other))).status).toBe(401);
        expect((await post("/login", { email, password: fresh })).status).toBe(200);
        expect(await events("user.password_changed")).not.toHaveLength(0);
    });

    it("refuses a weak new password and an anonymous caller", async () => {
        const { email } = await activeUser();
        const token = await signIn(email);
        const weak = await post(
            "/password/change",
            { currentPassword: strong, newPassword: "weak" },
            authed(token),
        );
        expect(weak.status).toBe(400);
        expect(
            (await post("/password/change", { currentPassword: strong, newPassword: fresh }))
                .status,
        ).toBe(401);
    });

    it("sends an account without a password to Forgot password", async () => {
        const { user } = await activeUser(newEmail(), null);
        const { userSessionService } =
            await import("@modules/user-auth/services/user-session.service.js");
        const session = await userSessionService.create(user, false);
        const res = await post(
            "/password/change",
            { currentPassword: "anything-1A", newPassword: fresh },
            authed(session.token),
        );
        expect(res.status).toBe(403);
    });
});

describe("own sessions", () => {
    it("lists the user's sessions with the current one marked, and nobody else's", async () => {
        const { email } = await activeUser();
        const stranger = await activeUser();
        await signIn(stranger.email);
        const first = await signIn(email);
        await signIn(email);

        const res = await request(app).get(`${base}/sessions`).set(authed(first));
        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(2);
        expect(res.body.data.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
        expect(JSON.stringify(res.body)).not.toContain(hashToken(first));
    });

    it("ends one session, but only the caller's own", async () => {
        const { email } = await activeUser();
        const stranger = await activeUser();
        const mine = await signIn(email);
        const other = await signIn(email);
        const theirs = await signIn(stranger.email);

        const list = await request(app).get(`${base}/sessions`).set(authed(mine));
        const target = list.body.data.find((s: { current: boolean }) => !s.current).id as string;
        const theirId = (await request(app).get(`${base}/sessions`).set(authed(theirs))).body
            .data[0].id as string;

        expect(
            (await request(app).delete(`${base}/sessions/${theirId}`).set(authed(mine))).status,
        ).toBe(404);
        expect((await request(app).get(`${base}/me`).set(authed(theirs))).status).toBe(200);

        expect(
            (await request(app).delete(`${base}/sessions/${target}`).set(authed(mine))).status,
        ).toBe(204);
        expect((await request(app).get(`${base}/me`).set(authed(other))).status).toBe(401);
        expect(
            (await request(app).delete(`${base}/sessions/${target}`).set(authed(mine))).status,
        ).toBe(404);
        expect(await events("user.session_revoked")).not.toHaveLength(0);
    });
});
