import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@shared/security/password.service.js";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { userRepository } from "@modules/user-auth/repositories/user.repository.js";
import { userSessionService } from "@modules/user-auth/services/user-session.service.js";
import { connectIsolatedDb } from "./helpers.js";

const secret = "test-user-bff-secret-0123456789-abcdefgh";
const base = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let counter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("userprofile");
    await Promise.all([UserModel.init(), UserRoleModel.init(), UserSessionModel.init()]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const headers = (token: string) => ({
    "x-user-bff-key": secret,
    "x-user-client-ip": "10.8.0.1",
    authorization: `Bearer ${token}`,
});

const makeUser = async (extra: object = {}) => {
    const user = await userRepository.create({
        email: `profile${++counter}@example.com`,
        name: "Profile Person",
        status: "active",
        passwordHash: await hashPassword("Strong-Pass-1"),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        ...extra,
    });
    await UserRoleModel.create({ userId: user._id, role: "client" });
    const { token } = await userSessionService.create(user, true);
    return { user, token };
};

const get = (token: string) => request(app).get(`${base}/profile`).set(headers(token));
const patch = (token: string, body: object) =>
    request(app).patch(`${base}/profile`).set(headers(token)).send(body);

describe("profile", () => {
    it("returns defaults for a new account without exposing secrets", async () => {
        const { token } = await makeUser();
        const res = await get(token);

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({
            name: "Profile Person",
            phone: null,
            roles: ["client"],
            hasPassword: true,
            hasGoogle: false,
            deletionScheduledAt: null,
            preferences: {
                language: "en",
                outputLanguage: "en",
                timezone: "UTC",
                weekStart: "mon",
                notifications: { productUpdates: true, marketing: false },
            },
        });
        expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|argon/i);
    });

    it("changes only the fields sent and audits their names, never their values", async () => {
        const { user, token } = await makeUser();
        const res = await patch(token, {
            name: "New Name",
            phone: "+880 1700-000000",
            preferences: {
                language: "bn",
                timezone: "Asia/Dhaka",
                notifications: { marketing: true },
            },
        });

        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({
            name: "New Name",
            phone: "+880 1700-000000",
            preferences: {
                language: "bn",
                outputLanguage: "bn",
                timezone: "Asia/Dhaka",
                weekStart: "mon",
                notifications: { productUpdates: true, marketing: true },
            },
        });

        const event = await AuditEventModel.findOne({
            event: "user.profile_updated",
            actorId: user._id,
        })
            .lean()
            .exec();
        expect(event?.metadata.fields).toEqual(
            expect.arrayContaining([
                "name",
                "phone",
                "preferences.language",
                "preferences.timezone",
                "preferences.notifications.marketing",
            ]),
        );
        expect(JSON.stringify(event)).not.toContain("New Name");
        expect(JSON.stringify(event)).not.toContain("1700");
    });

    it("lets output language differ from the interface language, and be cleared", async () => {
        const { token } = await makeUser();
        const set = await patch(token, { preferences: { language: "bn", outputLanguage: "en" } });
        expect(set.body.data.preferences).toMatchObject({ language: "bn", outputLanguage: "en" });

        const cleared = await patch(token, { preferences: { outputLanguage: null } });
        expect(cleared.body.data.preferences.outputLanguage).toBe("bn");
    });

    it("clears the phone number with null", async () => {
        const { token } = await makeUser({ phone: "+8801700000000" });
        const res = await patch(token, { phone: null });
        expect(res.body.data.phone).toBeNull();
    });

    it("refuses an email change, an unknown field, bad values and an empty body", async () => {
        const { token } = await makeUser();
        for (const body of [
            { email: "other@example.com" },
            { roles: ["agency"] },
            { status: "suspended" },
            { name: "x" },
            { phone: "call me" },
            { preferences: { timezone: "Mars/Olympus" } },
            { preferences: { language: "fr" } },
            { preferences: { notifications: { security: false } } },
            {},
        ]) {
            expect([JSON.stringify(body), (await patch(token, body)).status]).toEqual([
                JSON.stringify(body),
                400,
            ]);
        }
    });

    it("needs a session and only ever touches the caller's own record", async () => {
        const first = await makeUser();
        const second = await makeUser();
        expect(
            (await request(app).get(`${base}/profile`).set({ "x-user-bff-key": secret })).status,
        ).toBe(401);

        await patch(first.token, { name: "First Changed" });
        expect((await get(second.token)).body.data.name).toBe("Profile Person");
        expect((await get(first.token)).body.data.name).toBe("First Changed");
    });

    it("is refused for a suspended account", async () => {
        const { user, token } = await makeUser();
        await userRepository.updateById(user._id, { $set: { status: "suspended" } });
        expect((await get(token)).status).toBe(401);
        expect((await patch(token, { name: "Hacked Name" })).status).toBe(401);
    });
});
