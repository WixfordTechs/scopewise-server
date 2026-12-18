import type { Express } from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { userRepository } from "@modules/user-auth/repositories/user.repository.js";
import { userRoleRepository } from "@modules/user-auth/repositories/user-role.repository.js";
import { UserVerificationCodeModel } from "@modules/user-auth/models/user-verification-code.model.js";
import { UserGoogleAuthService } from "@modules/user-auth/services/user-google-auth.service.js";
import { googleToken, jwksResponse } from "../helpers/google.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { connectIsolatedDb } from "./helpers.js";
import { driveOutbox } from "./outbox-drive.js";

interface SentMail {
    to: string;
    subject: string;
    text: string;
}
const sentMail = vi.hoisted(() => ({ sent: [] as SentMail[] }));
vi.mock("@utils/mailer.js", () => ({
    mailer: {
        isConfigured: () => true,
        send: (message: SentMail) => {
            sentMail.sent.push(message);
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
let app: Express;
let cleanup: () => Promise<void>;
let counter = 0;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("usergoogle");
    await Promise.all([
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        OutboxModel.init(),
    ]);
    vi.stubGlobal(
        "fetch",
        vi.fn(async () => jwksResponse()),
    );
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterEach(() => {
    counter += 1;
});

afterAll(async () => {
    vi.unstubAllGlobals();
    await cleanup();
});

const post = (body: object) =>
    request(app)
        .post("/api/v1/auth/google")
        .set({
            "x-user-bff-key": secret,
            "x-user-client-ip": `10.3.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
        })
        .send(body);

const person = () => ({
    sub: `google-sub-${counter}-${Math.random().toString(36).slice(2)}`,
    email: `g${counter}-${Math.random().toString(36).slice(2, 8)}@example.com`,
});

describe("Google sign-in", () => {
    it("asks for a role and the terms before creating anything", async () => {
        const p = person();
        const res = await post({ idToken: googleToken(p) });
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ registrationRequired: true, email: p.email });
        expect(await userRepository.findByEmail(p.email)).toBeNull();

        const noTerms = await post({ idToken: googleToken(p), role: "client" });
        expect(noTerms.body.data.registrationRequired).toBe(true);
        expect(await userRepository.findByEmail(p.email)).toBeNull();
    });

    it("creates an active, verified account with the chosen role and an editable name", async () => {
        const p = person();
        const res = await post({
            idToken: googleToken(p),
            role: "agency",
            acceptTerms: true,
            name: "Chosen Name",
            remember: true,
        });
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({
            registrationRequired: false,
            persistent: true,
            user: { email: p.email, name: "Chosen Name", roles: ["agency"] },
        });
        const user = await userRepository.findByEmail(p.email);
        expect(user).toMatchObject({
            status: "active",
            googleSubject: p.sub,
            termsVersion: "draft-1",
        });
        expect(user?.emailVerifiedAt).toBeDefined();
        expect(user?.passwordHash).toBeUndefined();
        const signedUp = await AuditEventModel.findOne({
            event: "user.signed_up",
            targetId: user!._id,
        }).lean();
        expect(signedUp?.metadata).toEqual({ role: "agency", method: "google" });
    });

    it("signs a returning user straight in and the token works", async () => {
        const p = person();
        await post({ idToken: googleToken(p), role: "client", acceptTerms: true });
        const again = await post({ idToken: googleToken(p) });
        expect(again.body.data.registrationRequired).toBe(false);

        const me = await request(app)
            .get("/api/v1/auth/me")
            .set({ "x-user-bff-key": secret, authorization: `Bearer ${again.body.data.token}` });
        expect(me.status).toBe(200);
    });

    it("links to an existing verified password account by email, once", async () => {
        const p = person();
        const existing = await userRepository.create({
            email: p.email,
            name: "Existing",
            status: "active",
            emailVerifiedAt: new Date(),
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
        });
        await userRoleRepository.create({ userId: existing._id, role: "client" });

        const res = await post({ idToken: googleToken(p) });
        expect(res.body.data.registrationRequired).toBe(false);
        expect((await userRepository.findByEmail(p.email))?.googleSubject).toBe(p.sub);
        expect(await UserModel.countDocuments({ email: p.email })).toBe(1);
        expect(
            await AuditEventModel.countDocuments({
                event: "user.google_linked",
                targetId: existing._id,
            }),
        ).toBe(1);

        await post({ idToken: googleToken(p) });
        expect(
            await AuditEventModel.countDocuments({
                event: "user.google_linked",
                targetId: existing._id,
            }),
        ).toBe(1);
    });

    describe("an unfinished sign-up for the same email", () => {
        const squat = async (email: string) => {
            const user = await userRepository.create({
                email,
                name: "Squatter",
                status: "pending",
                passwordHash: "squatter-hash",
                termsVersion: "draft-1",
                termsAcceptedAt: new Date(),
            });
            await userRoleRepository.create({ userId: user._id, role: "client" });
            await UserVerificationCodeModel.create({
                _id: user._id,
                codeHash: "x",
                codeExpiresAt: new Date(Date.now() + 60_000),
                failedAttempts: 0,
                lastSentAt: new Date(),
                windowStartedAt: new Date(),
                sentInWindow: 1,
                purgeAt: new Date(Date.now() + 3_600_000),
            });
            return user;
        };

        it("asks for a role and the terms first and changes nothing", async () => {
            const p = person();
            await squat(p.email);
            const res = await post({ idToken: googleToken(p) });
            expect(res.status).toBe(200);
            expect(res.body.data).toMatchObject({ registrationRequired: true, email: p.email });
            expect(await userRepository.findByEmail(p.email)).toMatchObject({
                status: "pending",
                name: "Squatter",
            });
        });

        it("is taken over: password gone, active, Google linked, one audit event, one email", async () => {
            const p = person();
            const squatter = await squat(p.email);
            sentMail.sent.length = 0;

            const res = await post({
                idToken: googleToken({ ...p, name: "Real Person" }),
                role: "agency",
                acceptTerms: true,
            });
            expect(res.status).toBe(200);
            expect(res.body.data).toMatchObject({
                registrationRequired: false,
                user: { email: p.email, roles: ["agency"] },
            });

            const user = await UserModel.findById(squatter._id).select("+passwordHash").lean();
            expect(user).toMatchObject({ status: "active", googleSubject: p.sub });
            expect(user?.passwordHash).toBeUndefined();
            expect(user?.name).not.toBe("Squatter");
            expect(user?.emailVerifiedAt).toBeInstanceOf(Date);
            expect(await UserModel.countDocuments({ email: p.email })).toBe(1);
            expect(await UserVerificationCodeModel.countDocuments({ _id: squatter._id })).toBe(0);
            expect(
                await AuditEventModel.countDocuments({
                    event: "user.google_linked_and_activated",
                    targetId: squatter._id,
                }),
            ).toBe(1);
            await driveOutbox();
            expect(sentMail.sent.some((m) => m.to === p.email && /active/i.test(m.subject))).toBe(
                true,
            );
            expect(
                await OutboxModel.countDocuments({
                    type: "user.google_activated",
                    aggregateId: squatter._id.toString(),
                }),
            ).toBeGreaterThan(0);
        });

        it("leaves the squatter unable to sign in with the old password", async () => {
            const p = person();
            const password = "Squatter-Pass-1";
            const signup = await request(app)
                .post("/api/v1/auth/signup")
                .set({ "x-user-bff-key": secret, "x-user-client-ip": "10.9.9.9" })
                .send({
                    name: "Squatter",
                    email: p.email,
                    password,
                    role: "client",
                    acceptTerms: true,
                });
            expect(signup.status).toBeLessThan(300);

            await post({ idToken: googleToken(p), role: "client", acceptTerms: true });
            const login = await request(app)
                .post("/api/v1/auth/login")
                .set({ "x-user-bff-key": secret, "x-user-client-ip": "10.9.9.10" })
                .send({ email: p.email, password });
            expect(login.status).toBe(401);
        });
    });

    it("refuses a suspended account", async () => {
        const p = person();
        await post({ idToken: googleToken(p), role: "client", acceptTerms: true });
        await UserModel.updateOne({ email: p.email }, { $set: { status: "suspended" } });
        expect((await post({ idToken: googleToken(p) })).status).toBe(401);
    });

    it("does not let a changed email hijack a linked account", async () => {
        const p = person();
        await post({ idToken: googleToken(p), role: "client", acceptTerms: true });
        const renamed = await post({
            idToken: googleToken({ sub: p.sub, email: "new-address@example.com" }),
        });
        expect(renamed.body.data.user.email).toBe(p.email);
    });

    it("rejects forged, unverified and malformed tokens", async () => {
        const p = person();
        const body = { role: "client", acceptTerms: true };
        expect((await post({ idToken: googleToken(p, { wrongKey: true }), ...body })).status).toBe(
            401,
        );
        expect(
            (await post({ idToken: googleToken({ ...p, email_verified: false }), ...body })).status,
        ).toBe(401);
        expect((await post({ idToken: "x" })).status).toBe(400);
        expect(await userRepository.findByEmail(p.email)).toBeNull();
    });

    it("answers 503 when Google sign-in is not configured", async () => {
        const service = new UserGoogleAuthService({
            isConfigured: () => false,
            verify: vi.fn(),
        } as never);
        await expect(
            service.signIn({ idToken: "x", remember: false }, { ip: "1.1.1.1" }),
        ).rejects.toMatchObject({
            httpStatus: 503,
        });
    });
});
