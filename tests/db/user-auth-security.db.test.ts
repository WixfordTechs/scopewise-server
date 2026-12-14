import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { UserLoginAttemptModel } from "@modules/user-auth/models/user-login-attempt.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserTokenModel } from "@modules/user-auth/models/user-token.model.js";
import { UserVerificationCodeModel } from "@modules/user-auth/models/user-verification-code.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import {
    forgot_ip_max_requests,
    login_ip_max_failures,
    resend_ip_max_requests,
    reset_ip_max_requests,
    signup_ip_max_requests,
    verify_ip_max_requests,
} from "@modules/user-auth/constants/user-auth.constants.js";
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
let emailCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("usersecurity");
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

const freshIp = () => `10.7.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;
const bff = (ip = freshIp()) => ({ "x-user-bff-key": secret, "x-user-client-ip": ip });
const newEmail = () => `security${++emailCounter}@example.com`;

const post = (path: string, body: object, headers: Record<string, string> = bff()) =>
    request(app).post(`${base}${path}`).set(headers).send(body);

const lastCode = async (to: string): Promise<string> => {
    await driveOutbox();
    const message = [...mail.sent].reverse().find((m) => m.to === to);
    const code = /\b(\d{6})\b/.exec(message?.text ?? "")?.[1];
    if (!code) throw new Error(`no code sent to ${to}`);
    return code;
};

const verified = async () => {
    const email = newEmail();
    await post("/signup", {
        email,
        name: "Sec Test",
        password: strong,
        role: "client",
        acceptTerms: true,
    });
    const res = await post("/verify-email", { email, code: await lastCode(email) });
    return { email, token: res.body.data.token as string };
};

const statusesFor = async (path: string, calls: number, body: () => object) => {
    const headers = bff();
    const statuses: number[] = [];
    for (let i = 0; i < calls; i += 1) {
        statuses.push((await post(path, body(), headers)).status);
    }
    return statuses;
};

describe("per-route IP limits", () => {
    const cases: [string, string, number, () => object][] = [
        [
            "sign-up",
            "/signup",
            signup_ip_max_requests,
            () => ({
                email: newEmail(),
                name: "A",
                password: strong,
                role: "client",
                acceptTerms: true,
            }),
        ],
        [
            "email verification",
            "/verify-email",
            verify_ip_max_requests,
            () => ({ email: newEmail(), code: "000000" }),
        ],
        [
            "code resend",
            "/verify-email/resend",
            resend_ip_max_requests,
            () => ({ email: newEmail() }),
        ],
        [
            "forgot password",
            "/password/forgot",
            forgot_ip_max_requests,
            () => ({ email: newEmail() }),
        ],
        [
            "password reset",
            "/password/reset",
            reset_ip_max_requests,
            () => ({ token: "x".repeat(43), password: strong }),
        ],
    ];

    it.each(cases)(
        "%s answers 429 after the limit and not before",
        async (_name, path, limit, body) => {
            const statuses = await statusesFor(path, limit + 1, body);
            expect(statuses.slice(0, limit)).not.toContain(429);
            expect(statuses[limit]).toBe(429);
        },
    );

    it("counts only failed sign-ins, so a good user is not locked out by their own successes", async () => {
        const { email } = await verified();
        const headers = bff();
        for (let i = 0; i < login_ip_max_failures + 3; i += 1) {
            expect((await post("/login", { email, password: strong }, headers)).status).toBe(200);
        }
        const failures: number[] = [];
        for (let i = 0; i < login_ip_max_failures + 1; i += 1) {
            // A new address each time, so the per-account slowdown does not mask the IP limit.
            failures.push(
                (await post("/login", { email: newEmail(), password: "Wrong-Pass-9" }, headers))
                    .status,
            );
        }
        expect(failures.slice(0, login_ip_max_failures)).not.toContain(429);
        expect(failures[login_ip_max_failures]).toBe(429);
    });

    it("limits each client address separately", async () => {
        const body = () => ({ email: newEmail() });
        const first = await statusesFor("/password/forgot", forgot_ip_max_requests + 1, body);
        expect(first[forgot_ip_max_requests]).toBe(429);
        expect((await post("/password/forgot", body())).status).toBe(202);
    });
});

describe("session fixation and replay", () => {
    it("issues a new token at every sign-in and ignores a token the client supplies", async () => {
        const { email, token: first } = await verified();
        const planted = "p".repeat(43);

        const second = await request(app)
            .post(`${base}/login`)
            .set({ ...bff(), authorization: `Bearer ${planted}` })
            .send({ email, password: strong });
        expect(second.status).toBe(200);

        const issued = second.body.data.token as string;
        expect(issued).not.toBe(planted);
        expect(issued).not.toBe(first);
        const check = (token: string) =>
            request(app)
                .get(`${base}/me`)
                .set({ ...bff(), authorization: `Bearer ${token}` });
        expect((await check(planted)).status).toBe(401);
        expect((await check(issued)).status).toBe(200);
    });

    it("rejects a token after logout, and a logged-out token cannot be revived by signing in again", async () => {
        const { email, token } = await verified();
        const auth = { ...bff(), authorization: `Bearer ${token}` };
        expect((await request(app).post(`${base}/logout`).set(auth)).status).toBeLessThan(300);
        expect((await request(app).get(`${base}/me`).set(auth)).status).toBe(401);

        await post("/login", { email, password: strong });
        expect((await request(app).get(`${base}/me`).set(auth)).status).toBe(401);
    });

    it("never stores a session token, code or reset token in plain text", async () => {
        const { email, token } = await verified();
        await post("/password/forgot", { email });
        await driveOutbox();
        const resetLink = mail.sent.find((m) => m.to === email && /reset/i.test(m.subject))?.text;
        const resetToken = /token=([\w-]{20,})/.exec(resetLink ?? "")?.[1];

        const dump = JSON.stringify([
            await UserSessionModel.find().lean().exec(),
            await UserTokenModel.find().lean().exec(),
            await UserVerificationCodeModel.find().lean().exec(),
        ]);
        expect(dump).not.toContain(token);
        if (resetToken) expect(dump).not.toContain(resetToken);
        expect(resetToken).toBeDefined();
    });

    it("spends a reset link once and ends every session when it is used", async () => {
        const { email, token } = await verified();
        await post("/password/forgot", { email });
        await driveOutbox();
        const link = mail.sent.find((m) => m.to === email && /reset/i.test(m.subject))?.text ?? "";
        const resetToken = /token=([\w-]{20,})/.exec(link)?.[1] ?? "";

        expect(
            (await post("/password/reset", { token: resetToken, password: "New-Pass-1234" }))
                .status,
        ).toBe(200);
        expect(
            (await post("/password/reset", { token: resetToken, password: "Other-Pass-1234" }))
                .status,
        ).toBe(400);
        expect(
            (
                await request(app)
                    .get(`${base}/me`)
                    .set({ ...bff(), authorization: `Bearer ${token}` })
            ).status,
        ).toBe(401);
        expect((await post("/login", { email, password: "New-Pass-1234" })).status).toBe(200);
    });
});

describe("enumeration", () => {
    it("answers forgot-password and resend the same for known and unknown emails", async () => {
        const { email } = await verified();
        for (const path of ["/password/forgot", "/verify-email/resend"]) {
            const known = await post(path, { email });
            const unknown = await post(path, { email: newEmail() });
            expect(known.status).toBe(unknown.status);
            expect(known.body.message).toBe(unknown.body.message);
        }
    });
});
