import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { verifyPassword } from "@modules/staff-auth/services/password.service.js";
import {
    assertSeedAllowed,
    seed_staff,
    seedStaff,
    SeedRefusedError,
} from "@modules/staff-auth/seed/staff-seed.js";
import { connectIsolatedDb } from "./helpers.js";

const password = "Admin@123456";
let cleanup: () => Promise<void>;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("staffseed");
    await StaffModel.init();
});

beforeEach(async () => {
    await StaffModel.deleteMany({});
});

afterAll(async () => {
    await cleanup();
});

const run = (overrides: Partial<Parameters<typeof seedStaff>[0]> = {}) =>
    seedStaff({ isProduction: false, password, staff: staffRepository, ...overrides });

describe("seedStaff", () => {
    it("creates the four active staff accounts sharing the configured password", async () => {
        const emails = await run();

        expect(emails).toEqual([
            "admin.wixford@gmail.test",
            "analyst.wixford@gmail.test",
            "finance.wixford@gmail.test",
            "support.wixford@gmail.test",
        ]);
        for (const member of seed_staff) {
            const staff = await staffRepository.findByEmailWithPassword(member.email);
            expect(staff).toMatchObject({ role: member.role, status: "active", name: member.name });
            expect(staff?.passwordHash).toMatch(/^\$argon2id\$/);
            expect(await verifyPassword(staff?.passwordHash ?? "", password)).toBe(true);
        }
    });

    it("refuses and changes nothing when any staff already exists", async () => {
        const existing = await staffRepository.create({
            email: "existing@example.com",
            role: "admin",
            status: "active",
            passwordHash: "keep-me",
        });

        await expect(run()).rejects.toThrow(SeedRefusedError);

        expect(await staffRepository.count()).toBe(1);
        expect((await staffRepository.findByEmailWithPassword(existing.email))?.passwordHash).toBe(
            "keep-me",
        );
    });

    it("refuses in production even when the password is set", async () => {
        await expect(run({ isProduction: true })).rejects.toThrow(/production/);
        expect(await staffRepository.count()).toBe(0);
    });

    it("refuses without a password or with a weak one", async () => {
        await expect(run({ password: undefined })).rejects.toThrow(/not set/);
        await expect(run({ password: "weak" })).rejects.toThrow(/too weak/);
        expect(await staffRepository.count()).toBe(0);
    });

    it("exposes the database-free checks for the script", () => {
        expect(() => assertSeedAllowed({ isProduction: true, password })).toThrow(SeedRefusedError);
        expect(assertSeedAllowed({ isProduction: false, password })).toBe(password);
    });
});
