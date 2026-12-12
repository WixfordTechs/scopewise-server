import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { StaffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { StaffSessionRepository } from "@modules/staff-auth/repositories/staff-session.repository.js";
import { StaffTokenRepository } from "@modules/staff-auth/repositories/staff-token.repository.js";
import { connectIsolatedDb } from "./helpers.js";

const staff = new StaffRepository();
const sessions = new StaffSessionRepository();
const tokens = new StaffTokenRepository();
let cleanup: () => Promise<void>;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("staffauth");
    await Promise.all([StaffModel.init(), StaffSessionModel.init(), StaffTokenModel.init()]);
});

afterAll(async () => {
    await cleanup();
});

const hoursFromNow = (hours: number): Date => new Date(Date.now() + hours * 3_600_000);

describe("staff model", () => {
    it("applies safe defaults and reserves the 2FA fields", async () => {
        const created = await staff.create({ email: "Defaults@Example.com", role: "support" });
        const found = await staff.findByEmail("defaults@example.com");

        expect(created.email).toBe("defaults@example.com");
        expect(found?.status).toBe("invited");
        expect(found?.sessionIdleMinutes).toBe(30);
        expect(found?.twoFactorEnabled).toBe(false);
        expect(found?.failedLoginCount).toBe(0);
    });

    it("enforces unique emails regardless of case", async () => {
        await staff.create({ email: "dup@example.com", role: "admin" });

        await expect(
            staff.create({ email: "DUP@example.com", role: "admin" }),
        ).rejects.toMatchObject({
            code: 11000,
        });
    });

    it("rejects unknown roles, statuses and idle timeouts", async () => {
        await expect(
            staff.create({ email: "r@example.com", role: "root" as never }),
        ).rejects.toThrow();
        await expect(
            staff.create({ email: "s@example.com", role: "admin", status: "banned" as never }),
        ).rejects.toThrow();
        await expect(
            staff.create({ email: "t@example.com", role: "admin", sessionIdleMinutes: 45 }),
        ).rejects.toThrow();
    });

    it("hides the password hash and 2FA secret unless asked", async () => {
        await staff.create({
            email: "secret@example.com",
            role: "admin",
            passwordHash: "hash-value",
            twoFactorSecret: "totp-secret",
        });

        const plain = await staff.findByEmail("secret@example.com");
        const withPassword = await staff.findByEmailWithPassword("secret@example.com");

        expect(plain?.passwordHash).toBeUndefined();
        expect(plain?.twoFactorSecret).toBeUndefined();
        expect(withPassword?.passwordHash).toBe("hash-value");
    });

    it("counts staff by status and role", async () => {
        await staff.create({ email: "c1@example.com", role: "finance", status: "active" });
        await staff.create({ email: "c2@example.com", role: "finance", status: "suspended" });

        expect(await staff.countByStatusAndRole("active", "finance")).toBe(1);
    });
});

describe("staff sessions", () => {
    it("stores unique token hashes and lists only live sessions", async () => {
        const owner = await staff.create({ email: "sess@example.com", role: "admin" });
        const base = { staffId: owner._id, lastSeenAt: new Date() };
        const live = await sessions.create({
            ...base,
            tokenHash: "h-live",
            expiresAt: hoursFromNow(1),
        });
        await sessions.create({ ...base, tokenHash: "h-old", expiresAt: hoursFromNow(-1) });
        const revoked = await sessions.create({
            ...base,
            tokenHash: "h-revoked",
            expiresAt: hoursFromNow(1),
        });
        await sessions.revokeById(revoked._id, "logout");

        await expect(
            sessions.create({ ...base, tokenHash: "h-live", expiresAt: hoursFromNow(1) }),
        ).rejects.toMatchObject({ code: 11000 });
        const active = await sessions.listActiveForStaff(owner._id, new Date());
        expect(active.map((s) => s._id.toString())).toEqual([live._id.toString()]);
        expect((await sessions.findByTokenHash("h-revoked"))?.revokeReason).toBe("logout");
    });

    it("revokes every open session of one staff member only", async () => {
        const a = await staff.create({ email: "ra@example.com", role: "admin" });
        const b = await staff.create({ email: "rb@example.com", role: "admin" });
        const base = { lastSeenAt: new Date(), expiresAt: hoursFromNow(1) };
        await sessions.create({ ...base, staffId: a._id, tokenHash: "ra-1" });
        await sessions.create({ ...base, staffId: a._id, tokenHash: "ra-2" });
        await sessions.create({ ...base, staffId: b._id, tokenHash: "rb-1" });

        expect(await sessions.revokeAllForStaff(a._id, "suspended")).toBe(2);
        expect(await sessions.listActiveForStaff(a._id, new Date())).toHaveLength(0);
        expect(await sessions.listActiveForStaff(b._id, new Date())).toHaveLength(1);
    });

    it("declares a TTL index on expiresAt", async () => {
        const indexes = await StaffSessionModel.collection.indexes();
        expect(indexes.some((i) => i.key.expiresAt === 1 && i.expireAfterSeconds === 0)).toBe(true);
    });
});

describe("staff tokens", () => {
    it("finds a usable token once and rejects it after use", async () => {
        const owner = await staff.create({ email: "tok@example.com", role: "analyst" });
        const token = await tokens.create({
            staffId: owner._id,
            purpose: "invite",
            tokenHash: "t-invite",
            expiresAt: hoursFromNow(72),
        });

        expect(await tokens.findUsable("t-invite", "invite", new Date())).not.toBeNull();
        expect(await tokens.findUsable("t-invite", "password_reset", new Date())).toBeNull();
        expect(await tokens.markUsed(token._id)).toBe(true);
        expect(await tokens.markUsed(token._id)).toBe(false);
        expect(await tokens.findUsable("t-invite", "invite", new Date())).toBeNull();
    });

    it("does not return expired tokens", async () => {
        const owner = await staff.create({ email: "exp@example.com", role: "analyst" });
        await tokens.create({
            staffId: owner._id,
            purpose: "password_reset",
            tokenHash: "t-expired",
            expiresAt: hoursFromNow(-1),
        });

        expect(await tokens.findUsable("t-expired", "password_reset", new Date())).toBeNull();
    });

    it("lets only one concurrent consumer win", async () => {
        const owner = await staff.create({ email: "race@example.com", role: "analyst" });
        const token = await tokens.create({
            staffId: owner._id,
            purpose: "invite",
            tokenHash: "t-race",
            expiresAt: hoursFromNow(1),
        });

        const results = await Promise.all(
            Array.from({ length: 10 }, () => tokens.markUsed(token._id)),
        );

        expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("replaces earlier tokens of the same purpose", async () => {
        const owner = await staff.create({ email: "repl@example.com", role: "analyst" });
        await tokens.create({
            staffId: owner._id,
            purpose: "invite",
            tokenHash: "t-first",
            expiresAt: hoursFromNow(1),
        });

        expect(await tokens.deleteForStaff(owner._id, "invite")).toBe(1);
        expect(await tokens.findUsable("t-first", "invite", new Date())).toBeNull();
    });
});
