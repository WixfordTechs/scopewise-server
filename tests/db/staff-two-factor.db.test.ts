import type { Express } from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { totpAt, timeStep } from "@shared/security/totp.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTwoFactorChallengeModel } from "@modules/staff-auth/models/staff-two-factor-challenge.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { staffTwoFactorService } from "@modules/staff-auth/services/staff-two-factor.service.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { connectIsolatedDb } from "./helpers.js";

const secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const base = "/api/v1/staff/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;
let counter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("stafftwofactor");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffLoginAttemptModel.init(),
        StaffTwoFactorChallengeModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterEach(() => {
    vi.restoreAllMocks();
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": secret,
    "x-staff-client-ip": `10.7.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const requireEnrolment = () =>
    vi
        .spyOn(staffTwoFactorService, "modeFor")
        .mockImplementation((staff) => (staff.twoFactorEnabled ? "verify" : "enroll"));

const newStaff = async (role: StaffRole = "admin") => {
    const email = `tf${++counter}-${Math.random().toString(36).slice(2, 7)}@example.com`;
    const staff = await staffRepository.create({
        email,
        name: "Two Factor",
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });
    return { email, id: staff._id.toString() };
};

const post = (path: string, body: object, headers: Record<string, string> = bff()) =>
    request(app).post(`${base}${path}`).set(headers).send(body);

const login = (email: string) => post("/login", { email, password });

/** Password, secret, first code: returns what a person ends up holding. */
const enrol = async (email: string) => {
    const first = await login(email);
    expect(first.body.data).toMatchObject({ twoFactorRequired: true, mode: "enroll" });
    const challengeToken = first.body.data.challengeToken as string;
    const started = await post("/2fa/enroll/start", { challengeToken });
    const key = started.body.data.secret as string;
    const code = totpAt(key, timeStep(new Date()));
    const done = await post("/2fa/enroll/confirm", { challengeToken, code });
    return { key, done, step: timeStep(new Date()) };
};

const codeFor = (key: string, offset = 0) => totpAt(key, timeStep(new Date()) + offset);

describe("staff two-factor", () => {
    it("is off unless required or enrolled, so ordinary sign-in is unchanged", async () => {
        const { email } = await newStaff();
        const res = await login(email);
        expect(res.status).toBe(200);
        expect(res.body.data.token).toBeTruthy();
        expect(res.body.data.twoFactorRequired).toBeUndefined();
    });

    it("forces enrolment, shows the secret, and signs in only after a correct first code", async () => {
        requireEnrolment();
        const { email, id } = await newStaff();
        const first = await login(email);
        expect(first.status).toBe(200);
        expect(first.body.data.token).toBeUndefined();
        const challengeToken = first.body.data.challengeToken as string;

        const started = await post("/2fa/enroll/start", { challengeToken });
        expect(started.status).toBe(200);
        expect(started.body.data.secret).toMatch(/^[A-Z2-7]{32}$/);
        expect(started.body.data.otpauthUrl).toContain("otpauth://totp/");
        const again = await post("/2fa/enroll/start", { challengeToken });
        expect(again.body.data.secret).toBe(started.body.data.secret);

        const wrong = await post("/2fa/enroll/confirm", { challengeToken, code: "000000" });
        expect(wrong.status).toBe(401);
        expect((await StaffModel.findById(id).lean())?.twoFactorEnabled).toBe(false);

        const key = started.body.data.secret as string;
        const ok = await post("/2fa/enroll/confirm", { challengeToken, code: codeFor(key) });
        expect(ok.status).toBe(200);
        expect(ok.body.data.token).toBeTruthy();
        expect(ok.body.data.staff.twoFactorEnabled).toBe(true);
        expect(ok.body.data.recoveryCodes).toHaveLength(10);
        expect(ok.body.data.recoveryCodes[0]).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);

        const stored = await StaffModel.findById(id)
            .select("+twoFactorSecret +twoFactorRecoveryHashes")
            .lean();
        expect(stored?.twoFactorEnabled).toBe(true);
        expect(stored?.twoFactorSecret).not.toContain(key);
        expect(stored?.twoFactorRecoveryHashes).toHaveLength(10);
        expect(JSON.stringify(stored)).not.toContain(ok.body.data.recoveryCodes[0]);
        expect(
            await AuditEventModel.countDocuments({
                event: "staff.two_factor_enabled",
                targetId: stored?._id,
            }),
        ).toBe(1);
        expect(await StaffTwoFactorChallengeModel.countDocuments({ staffId: stored?._id })).toBe(0);
    });

    it("asks for a code on later sign-ins, and a password alone gets no session", async () => {
        const { email } = await newStaff();
        requireEnrolment();
        const { key } = await enrol(email);
        vi.restoreAllMocks();

        const next = await login(email);
        expect(next.body.data).toMatchObject({ twoFactorRequired: true, mode: "verify" });
        expect(next.body.data.token).toBeUndefined();
        expect(
            await StaffSessionModel.countDocuments({ revokedAt: { $exists: false } }),
        ).toBeGreaterThan(0);

        const challengeToken = next.body.data.challengeToken as string;
        const wrong = await post("/2fa/verify", { challengeToken, code: "111111" });
        expect(wrong.status).toBe(401);
        expect(wrong.body.error.code).toBe("INVALID_TOKEN");

        const ok = await post("/2fa/verify", { challengeToken, code: codeFor(key, 1) });
        expect(ok.status).toBe(200);
        expect(ok.body.data.token).toBeTruthy();
        expect(ok.body.data.recoveryCodes).toBeUndefined();
    });

    it("never accepts the same code twice", async () => {
        const { email } = await newStaff();
        requireEnrolment();
        const { key } = await enrol(email);
        vi.restoreAllMocks();

        const code = codeFor(key, 1);
        const a = await login(email);
        expect(
            (await post("/2fa/verify", { challengeToken: a.body.data.challengeToken, code }))
                .status,
        ).toBe(200);
        const b = await login(email);
        const replay = await post("/2fa/verify", {
            challengeToken: b.body.data.challengeToken,
            code,
        });
        expect(replay.status).toBe(401);
    });

    it("burns the challenge after five wrong codes, even if the sixth is right", async () => {
        const { email } = await newStaff();
        requireEnrolment();
        const { key } = await enrol(email);
        vi.restoreAllMocks();

        const challengeToken = (await login(email)).body.data.challengeToken as string;
        for (let i = 0; i < 5; i += 1) {
            expect((await post("/2fa/verify", { challengeToken, code: "222222" })).status).toBe(
                401,
            );
        }
        const late = await post("/2fa/verify", { challengeToken, code: codeFor(key, -1) });
        expect(late.status).toBe(401);
        expect(late.body.error.message).toMatch(/expired/i);
    });

    it("accepts a recovery code once and counts what is left", async () => {
        const { email, id } = await newStaff();
        requireEnrolment();
        const { done } = await enrol(email);
        vi.restoreAllMocks();
        const [recovery] = done.body.data.recoveryCodes as string[];

        const a = await login(email);
        const ok = await post("/2fa/verify", {
            challengeToken: a.body.data.challengeToken,
            code: recovery!.toUpperCase(),
        });
        expect(ok.status).toBe(200);
        const stored = await StaffModel.findById(id).select("+twoFactorRecoveryHashes").lean();
        expect(stored?.twoFactorRecoveryHashes).toHaveLength(9);
        const event = await AuditEventModel.findOne({
            event: "staff.two_factor_recovery_used",
            targetId: stored?._id,
        }).lean();
        expect(event?.metadata).toEqual({ remaining: 9 });

        const b = await login(email);
        expect(
            (
                await post("/2fa/verify", {
                    challengeToken: b.body.data.challengeToken,
                    code: recovery!,
                })
            ).status,
        ).toBe(401);
    });

    it("rejects an unknown challenge and a verify challenge used for enrolment", async () => {
        const { email } = await newStaff();
        requireEnrolment();
        await enrol(email);
        vi.restoreAllMocks();

        const unknown = "x".repeat(43);
        expect(
            (await post("/2fa/verify", { challengeToken: unknown, code: "123456" })).status,
        ).toBe(401);
        expect((await post("/2fa/enroll/start", { challengeToken: unknown })).status).toBe(401);

        const verifyToken = (await login(email)).body.data.challengeToken as string;
        expect((await post("/2fa/enroll/start", { challengeToken: verifyToken })).status).toBe(401);
    });

    it("needs the BFF key like every staff route", async () => {
        const res = await request(app)
            .post(`${base}/2fa/verify`)
            .send({ challengeToken: "x".repeat(30), code: "123456" });
        expect(res.status).toBe(401);
    });

    it("stops a suspended person finishing sign-in", async () => {
        const { email, id } = await newStaff();
        requireEnrolment();
        const first = await login(email);
        await StaffModel.updateOne({ _id: id }, { $set: { status: "suspended" } });
        const res = await post("/2fa/enroll/start", {
            challengeToken: first.body.data.challengeToken,
        });
        expect(res.status).toBe(401);
    });

    it("lets another admin reset 2FA, ends sessions, and refuses a self reset", async () => {
        const target = await newStaff("analyst");
        const admin = await newStaff("admin");
        requireEnrolment();
        const { key, done } = await enrol(target.email);
        const adminLogin = await enrol(admin.email);
        vi.restoreAllMocks();
        const adminToken = adminLogin.done.body.data.token as string;
        const headers = () => ({ ...bff(), authorization: `Bearer ${adminToken}` });

        const self = await request(app)
            .post(`/api/v1/staff/members/${admin.id}/2fa/reset`)
            .set(headers());
        expect(self.status).toBe(409);

        const reset = await request(app)
            .post(`/api/v1/staff/members/${target.id}/2fa/reset`)
            .set(headers());
        expect(reset.status).toBe(200);
        expect(reset.body.data.twoFactorEnabled).toBe(false);

        const stored = await StaffModel.findById(target.id)
            .select("+twoFactorSecret +twoFactorRecoveryHashes")
            .lean();
        expect(stored?.twoFactorSecret).toBeNull();
        expect(stored?.twoFactorRecoveryHashes).toBeUndefined();
        const me = await request(app)
            .get(`${base}/me`)
            .set({ ...bff(), authorization: `Bearer ${done.body.data.token}` });
        expect(me.status).toBe(401);
        expect(
            await AuditEventModel.countDocuments({
                event: "staff.two_factor_reset",
                targetId: stored?._id,
            }),
        ).toBe(1);
        expect(key).toBeTruthy();

        const again = await request(app)
            .post(`/api/v1/staff/members/${target.id}/2fa/reset`)
            .set(headers());
        expect(again.status).toBe(409);
    });

    it("keeps secrets and recovery material out of every response and audit event", async () => {
        const { email } = await newStaff();
        requireEnrolment();
        const { key, done } = await enrol(email);
        const audits = JSON.stringify(await AuditEventModel.find({}).lean());
        expect(audits).not.toContain(key);
        for (const code of done.body.data.recoveryCodes as string[])
            expect(audits).not.toContain(code);
        expect(JSON.stringify(done.body)).not.toMatch(/twoFactorSecret|RecoveryHashes/);
    });
});
