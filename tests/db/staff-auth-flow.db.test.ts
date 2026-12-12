import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { hashPassword } from "@modules/staff-auth/services/password.service.js";
import { hashToken } from "@modules/staff-auth/services/token.service.js";
import type { StaffRole, StaffStatus } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { connectIsolatedDb } from "./helpers.js";

const secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const base = "/api/v1/staff/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("staffflow");
    await Promise.all([StaffModel.init(), StaffSessionModel.init(), StaffLoginAttemptModel.init()]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const newIp = (): string => `10.0.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;

const bff = (ip = newIp()) => ({ "x-staff-bff-key": secret, "x-staff-client-ip": ip });

const seedStaff = async (
    email: string,
    overrides: { role?: StaffRole; status?: StaffStatus; password?: string | null } = {},
) =>
    staffRepository.create({
        email,
        name: "Test Staff",
        role: overrides.role ?? "admin",
        status: overrides.status ?? "active",
        ...(overrides.password !== null && {
            passwordHash: await hashPassword(overrides.password ?? password),
        }),
    });

const login = (email: string, pass = password, ip?: string) =>
    request(app).post(`${base}/login`).set(bff(ip)).send({ email, password: pass });

const signIn = async (email: string): Promise<string> => {
    const res = await login(email);
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const authed = (token: string, ip?: string) => ({ ...bff(ip), authorization: `Bearer ${token}` });

describe("BFF boundary", () => {
    it("rejects calls without the shared secret", async () => {
        const res = await request(app).post(`${base}/login`).send({ email: "a@b.co", password });
        expect(res.status).toBe(401);
    });

    it("rejects a wrong secret", async () => {
        const res = await request(app)
            .post(`${base}/login`)
            .set({ "x-staff-bff-key": "x".repeat(40) })
            .send({ email: "a@b.co", password });
        expect(res.status).toBe(401);
    });
});

describe("POST /login", () => {
    it("signs in an active staff member and returns a token and profile", async () => {
        await seedStaff("login.ok@example.com", { role: "analyst" });

        const res = await login("Login.OK@Example.com");

        expect(res.status).toBe(200);
        expect(res.body.data.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(res.body.data.staff).toMatchObject({
            email: "login.ok@example.com",
            role: "analyst",
            permissions: ["review", "vet", "library"],
            twoFactorEnabled: false,
        });
        expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|twoFactorSecret|argon2/);
        const stored = await StaffSessionModel.findOne({
            tokenHash: hashToken(res.body.data.token as string),
        }).lean();
        expect(stored).not.toBeNull();
        expect(new Date(res.body.data.sessionExpiresAt).getTime()).toBeGreaterThan(
            Date.now() + 11 * 3_600_000,
        );
    });

    it("gives the same answer for a wrong password and an unknown email", async () => {
        await seedStaff("login.known@example.com");

        const wrong = await login("login.known@example.com", "Wrong@123456");
        const unknown = await login("nobody@example.com");

        expect(wrong.status).toBe(401);
        expect(unknown.status).toBe(401);
        expect(wrong.body.error.code).toBe("INVALID_CREDENTIALS");
        expect(wrong.body.error.message).toBe(unknown.body.error.message);
        expect(wrong.body.error.code).toBe(unknown.body.error.code);
    });

    it("refuses invited staff without a password and suspended staff with a correct one", async () => {
        await seedStaff("login.invited@example.com", { status: "invited", password: null });
        await seedStaff("login.suspended@example.com", { status: "suspended" });

        expect((await login("login.invited@example.com")).status).toBe(401);
        const suspended = await login("login.suspended@example.com");
        expect(suspended.status).toBe(401);
        expect(suspended.body.error.code).toBe("INVALID_CREDENTIALS");
    });

    it("validates the body", async () => {
        const res = await request(app).post(`${base}/login`).set(bff()).send({ email: "nope" });
        expect(res.status).toBe(400);
    });
});

describe("login protection", () => {
    it("blocks an IP for the window after five failures but never locks the account", async () => {
        await seedStaff("ip.block@example.com");
        const attackerIp = newIp();

        for (let i = 0; i < 5; i += 1) {
            const res = await login(`ip.block.${i}@example.com`, "Wrong@123456", attackerIp);
            expect(res.status).toBe(401);
        }
        const blocked = await login("ip.block@example.com", password, attackerIp);
        expect(blocked.status).toBe(429);

        const fromElsewhere = await login("ip.block@example.com", password, newIp());
        expect(fromElsewhere.status).toBe(200);
    });

    it("does not count successful sign-ins toward the IP block", async () => {
        await seedStaff("ip.success@example.com");
        const ip = newIp();

        for (let i = 0; i < 8; i += 1) {
            expect((await login("ip.success@example.com", password, ip)).status).toBe(200);
        }
    });

    it("slows an account after repeated failures from different IPs, even with the right password", async () => {
        await seedStaff("delay.account@example.com");

        for (let i = 0; i < 3; i += 1) {
            expect((await login("delay.account@example.com", "Wrong@123456")).status).toBe(401);
        }
        const tooSoon = await login("delay.account@example.com");

        expect(tooSoon.status).toBe(429);
    });

    it("throttles an unknown email exactly like a real one", async () => {
        for (let i = 0; i < 3; i += 1) await login("delay.ghost@example.com", "Wrong@123456");

        expect((await login("delay.ghost@example.com")).status).toBe(429);
    });

    it("lets the account in again once the delay has passed and clears the counter", async () => {
        await seedStaff("delay.release@example.com");
        for (let i = 0; i < 3; i += 1) await login("delay.release@example.com", "Wrong@123456");
        await StaffLoginAttemptModel.updateOne(
            { _id: hashToken("delay.release@example.com") },
            { $set: { lastFailedAt: new Date(Date.now() - 60_000) } },
        );

        expect((await login("delay.release@example.com")).status).toBe(200);
        expect(
            await StaffLoginAttemptModel.findById(hashToken("delay.release@example.com")),
        ).toBeNull();
    });
});

describe("sessions", () => {
    it("returns the profile for a valid token and 401 without one", async () => {
        await seedStaff("me.ok@example.com", { role: "finance" });
        const token = await signIn("me.ok@example.com");

        const me = await request(app).get(`${base}/me`).set(authed(token));
        const anonymous = await request(app).get(`${base}/me`).set(bff());

        expect(me.status).toBe(200);
        expect(me.body.data).toMatchObject({
            email: "me.ok@example.com",
            role: "finance",
            permissions: ["revenue"],
            sessionIdleMinutes: 30,
        });
        expect(anonymous.status).toBe(401);
    });

    it("rejects an unknown or malformed token", async () => {
        const res = await request(app).get(`${base}/me`).set(authed("not-a-real-token"));
        expect(res.status).toBe(401);
    });

    it("logout revokes only the current session", async () => {
        await seedStaff("logout.one@example.com");
        const first = await signIn("logout.one@example.com");
        const second = await signIn("logout.one@example.com");

        expect((await request(app).post(`${base}/logout`).set(authed(first))).status).toBe(204);

        expect((await request(app).get(`${base}/me`).set(authed(first))).status).toBe(401);
        expect((await request(app).get(`${base}/me`).set(authed(second))).status).toBe(200);
    });

    it("logout-all revokes every session of that staff member only", async () => {
        await seedStaff("logout.all@example.com");
        await seedStaff("logout.other@example.com");
        const a = await signIn("logout.all@example.com");
        const b = await signIn("logout.all@example.com");
        const other = await signIn("logout.other@example.com");

        expect((await request(app).post(`${base}/logout-all`).set(authed(a))).status).toBe(204);

        expect((await request(app).get(`${base}/me`).set(authed(a))).status).toBe(401);
        expect((await request(app).get(`${base}/me`).set(authed(b))).status).toBe(401);
        expect((await request(app).get(`${base}/me`).set(authed(other))).status).toBe(200);
    });

    it("expires after the staff member's idle timeout and does not slide the absolute expiry", async () => {
        await seedStaff("idle@example.com");
        const token = await signIn("idle@example.com");
        const tokenHash = hashToken(token);
        const before = await StaffSessionModel.findOne({ tokenHash }).lean();

        await StaffSessionModel.updateOne(
            { tokenHash },
            { $set: { lastSeenAt: new Date(Date.now() - 31 * 60_000) } },
        );

        expect((await request(app).get(`${base}/me`).set(authed(token))).status).toBe(401);
        const after = await StaffSessionModel.findOne({ tokenHash }).lean();
        expect(after?.revokeReason).toBe("idle");
        expect(after?.expiresAt.getTime()).toBe(before?.expiresAt.getTime());
    });

    it("honours a longer per-staff idle timeout", async () => {
        const staff = await seedStaff("idle.long@example.com");
        await staffRepository.updateById(staff._id, { $set: { sessionIdleMinutes: 480 } });
        const token = await signIn("idle.long@example.com");
        await StaffSessionModel.updateOne(
            { tokenHash: hashToken(token) },
            { $set: { lastSeenAt: new Date(Date.now() - 120 * 60_000) } },
        );

        const res = await request(app).get(`${base}/me`).set(authed(token));

        expect(res.status).toBe(200);
        expect(res.body.data.sessionIdleMinutes).toBe(480);
    });

    it("writes lastSeenAt at most once per interval", async () => {
        await seedStaff("seen@example.com");
        const token = await signIn("seen@example.com");
        const tokenHash = hashToken(token);
        const first = await StaffSessionModel.findOne({ tokenHash }).lean();

        await request(app).get(`${base}/me`).set(authed(token));
        const unchanged = await StaffSessionModel.findOne({ tokenHash }).lean();
        expect(unchanged?.lastSeenAt.getTime()).toBe(first?.lastSeenAt.getTime());

        await StaffSessionModel.updateOne(
            { tokenHash },
            { $set: { lastSeenAt: new Date(Date.now() - 5 * 60_000) } },
        );
        await request(app).get(`${base}/me`).set(authed(token));
        const refreshed = await StaffSessionModel.findOne({ tokenHash }).lean();
        expect(refreshed?.lastSeenAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    });

    it("rejects a session past its absolute expiry", async () => {
        await seedStaff("absolute@example.com");
        const token = await signIn("absolute@example.com");
        await StaffSessionModel.updateOne(
            { tokenHash: hashToken(token) },
            { $set: { expiresAt: new Date(Date.now() - 1_000) } },
        );

        expect((await request(app).get(`${base}/me`).set(authed(token))).status).toBe(401);
    });

    it("stops honouring a session as soon as the staff member is suspended", async () => {
        const staff = await seedStaff("suspend.live@example.com");
        const token = await signIn("suspend.live@example.com");

        await staffRepository.updateById(staff._id, { $set: { status: "suspended" } });

        expect((await request(app).get(`${base}/me`).set(authed(token))).status).toBe(401);
    });

    it("ignores a session whose staff record was removed", async () => {
        const staff = await seedStaff("removed@example.com");
        const token = await signIn("removed@example.com");

        await staffRepository.deleteById(staff._id);

        expect((await request(app).get(`${base}/me`).set(authed(token))).status).toBe(401);
        expect(Types.ObjectId.isValid(staff._id.toString())).toBe(true);
    });
});
