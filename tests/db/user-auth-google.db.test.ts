import type { Express } from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { userRepository } from "@modules/user-auth/repositories/user.repository.js";
import { userRoleRepository } from "@modules/user-auth/repositories/user-role.repository.js";
import { UserGoogleAuthService } from "@modules/user-auth/services/user-google-auth.service.js";
import { googleToken, jwksResponse } from "../helpers/google.js";
import { connectIsolatedDb } from "./helpers.js";

const secret = "test-user-bff-secret-0123456789-abcdefgh";
let app: Express;
let cleanup: () => Promise<void>;
let counter = 0;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("usergoogle");
    await Promise.all([UserModel.init(), UserRoleModel.init(), UserSessionModel.init()]);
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

    it("never links or takes over an unverified sign-up", async () => {
        const p = person();
        await userRepository.create({
            email: p.email,
            name: "Squatter",
            status: "pending",
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
        });
        const res = await post({ idToken: googleToken(p), role: "client", acceptTerms: true });
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe("EMAIL_NOT_VERIFIED");
        const user = await userRepository.findByEmail(p.email);
        expect(user).toMatchObject({ status: "pending", name: "Squatter" });
        expect(user?.googleSubject).toBeUndefined();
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
