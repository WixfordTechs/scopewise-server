import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { userRepository } from "@modules/user-auth/repositories/user.repository.js";
import { userRoleRepository } from "@modules/user-auth/repositories/user-role.repository.js";
import { UserSessionService } from "@modules/user-auth/services/user-session.service.js";
import { userSessionRepository } from "@modules/user-auth/repositories/user-session.repository.js";
import { connectIsolatedDb } from "./helpers.js";

const service = new UserSessionService();
let cleanup: () => Promise<void>;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("userauth");
    await Promise.all([UserModel.init(), UserRoleModel.init(), UserSessionModel.init()]);
});

afterAll(async () => {
    await cleanup();
});

let counter = 0;
const makeUser = async (status: "pending" | "active" | "suspended" = "active") => {
    const user = await userRepository.create({
        email: `Person${++counter}@Example.com`,
        name: "Person",
        status,
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
    });
    await userRoleRepository.create({ userId: user._id, role: "client" });
    return user;
};

const minutes = (value: number): number => value * 60_000;
const days = (value: number): number => value * 86_400_000;

describe("user and role storage", () => {
    it("lowercases email, hides the password hash and keeps the role off the user", async () => {
        const user = await makeUser();
        const found = await userRepository.findByEmail(user.email.toUpperCase());
        expect(found?.email).toBe(user.email);
        expect(found).not.toHaveProperty("role");
        expect(found?.passwordHash).toBeUndefined();
    });

    it("allows a second role later but never the same role twice", async () => {
        const user = await makeUser();
        await userRoleRepository.create({ userId: user._id, role: "agency" });
        expect(await userRoleRepository.rolesOf(user._id)).toEqual(["client", "agency"]);
        await expect(
            userRoleRepository.create({ userId: user._id, role: "agency" }),
        ).rejects.toThrow();
    });

    it("rejects a duplicate email", async () => {
        const user = await makeUser();
        await expect(
            userRepository.create({
                email: user.email,
                name: "Other",
                termsVersion: "draft-1",
                termsAcceptedAt: new Date(),
            }),
        ).rejects.toThrow();
    });
});

describe("user sessions", () => {
    it("remember me lasts 30 days, otherwise 12 hours", async () => {
        const user = await makeUser();
        const now = new Date();
        const remembered = await service.create(user, true, {}, now);
        const short = await service.create(user, false, {}, now);
        expect(remembered.expiresAt.getTime() - now.getTime()).toBe(days(30));
        expect(short.expiresAt.getTime() - now.getTime()).toBe(12 * 3_600_000);
        expect(remembered.persistent).toBe(true);
        expect(short.persistent).toBe(false);
    });

    it("stores only a hash and authenticates by the raw token", async () => {
        const user = await makeUser();
        const created = await service.create(user, true);
        const stored = await userSessionRepository.findByTokenHash(created.token);
        expect(stored).toBeNull();
        const principal = await service.authenticate(created.token);
        expect(principal).toMatchObject({ email: user.email, roles: ["client"], persistent: true });
    });

    it("ends a session after 7 days idle even when the lifetime remains", async () => {
        const user = await makeUser();
        const start = new Date();
        const created = await service.create(user, true, {}, start);
        await expect(
            service.authenticate(created.token, new Date(start.getTime() + days(7) + minutes(1))),
        ).rejects.toMatchObject({ httpStatus: 401 });
        await expect(service.authenticate(created.token, start)).rejects.toMatchObject({
            httpStatus: 401,
        });
    });

    it("activity within the window moves the idle clock but never the expiry", async () => {
        const user = await makeUser();
        const start = new Date();
        const created = await service.create(user, true, {}, start);
        const day5 = new Date(start.getTime() + days(5));
        const principal = await service.authenticate(created.token, day5);
        expect(principal.sessionExpiresAt.getTime()).toBe(created.expiresAt.getTime());
        const day11 = new Date(start.getTime() + days(11));
        await expect(service.authenticate(created.token, day11)).resolves.toBeDefined();
    });

    it("a non-remembered session is gone after 12 hours", async () => {
        const user = await makeUser();
        const start = new Date();
        const created = await service.create(user, false, {}, start);
        await expect(
            service.authenticate(created.token, new Date(start.getTime() + 13 * 3_600_000)),
        ).rejects.toMatchObject({ httpStatus: 401 });
    });

    it("refuses pending and suspended users and revoked sessions", async () => {
        const pending = await makeUser("pending");
        const suspended = await makeUser("suspended");
        const active = await makeUser();
        const a = await service.create(pending, true);
        const b = await service.create(suspended, true);
        const c = await service.create(active, true);
        await expect(service.authenticate(a.token)).rejects.toMatchObject({ httpStatus: 401 });
        await expect(service.authenticate(b.token)).rejects.toMatchObject({ httpStatus: 401 });
        await service.revoke(c.id, "logout");
        await expect(service.authenticate(c.token)).rejects.toMatchObject({ httpStatus: 401 });
    });

    it("revokeAll ends every session except the one named", async () => {
        const user = await makeUser();
        const keep = await service.create(user, true);
        const other = await service.create(user, true);
        const { Types } = await import("mongoose");
        await service.revokeAllForUser(user._id, "password_changed", {
            exceptId: new Types.ObjectId(keep.id),
        });
        await expect(service.authenticate(keep.token)).resolves.toBeDefined();
        await expect(service.authenticate(other.token)).rejects.toMatchObject({ httpStatus: 401 });
    });
});
