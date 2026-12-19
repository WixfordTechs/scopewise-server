import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Types } from "mongoose";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { NotificationPreferenceModel } from "@modules/notifications/models/notification-preference.model.js";
import { UserNotificationModel } from "@modules/notifications/models/user-notification.model.js";
import { userSessionService } from "@modules/user-auth/services/user-session.service.js";
import { userNotificationService } from "@modules/notifications/services/user-notification.service.js";
import { connectIsolatedDb } from "./helpers.js";

const bff = process.env.USER_BFF_SECRET ?? "";
const base = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let counter = 0;
let eventSeq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("notifprefs");
    await Promise.all([
        AuditEventModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        NotificationPreferenceModel.init(),
        UserNotificationModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const headers = (token: string) => ({
    "x-user-bff-key": bff,
    "x-user-client-ip": "10.9.0.1",
    authorization: `Bearer ${token}`,
});

const makeUser = async () => {
    const user = await UserModel.create({
        email: `notif${++counter}@example.com`,
        name: "Notif Person",
        status: "active",
        passwordHash: await hashPassword("Strong-Pass-1"),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role: "client" });
    const { token } = await userSessionService.create(user, true);
    return { user, token };
};

const getPrefs = (token: string) =>
    request(app).get(`${base}/notifications/preferences`).set(headers(token));
const patchPrefs = (token: string, body: object) =>
    request(app).patch(`${base}/notifications/preferences`).set(headers(token)).send(body);

const notice = async (userId: string, kind: string, event = `evt-${++eventSeq}`) =>
    userNotificationService.createOnce({
        userId,
        kind,
        title: `Title ${kind}`,
        subtitle: "Subtitle",
        href: "/workspace",
        sourceEventId: event,
    });

const countNotices = (userId: Types.ObjectId, kind: string) =>
    UserNotificationModel.countDocuments({ userId, kind });

describe("notification preferences (R3-08, X-NOT-01, N-NOT-03)", () => {
    it("defaults every optional category to on, saves partial changes and audits the field names", async () => {
        const { user, token } = await makeUser();
        expect((await getPrefs(token)).body.data).toEqual({
            preferences: { messages: true, bids: true, delivery: true },
        });

        const first = await patchPrefs(token, { bids: false });
        expect(first.status).toBe(200);
        expect(first.body.data).toEqual({
            preferences: { messages: true, bids: false, delivery: true },
        });
        const row = await NotificationPreferenceModel.findOne({ userId: user._id }).lean().exec();
        expect(row).toMatchObject({ messages: true, bids: false, delivery: true });

        const event = await AuditEventModel.findOne({
            event: "user.profile_updated",
            actorId: user._id,
        })
            .lean()
            .exec();
        expect(event?.metadata.fields).toEqual(["preferences.notifications.bids"]);

        const second = await patchPrefs(token, { delivery: false, messages: false });
        expect(second.body.data).toEqual({
            preferences: { messages: false, bids: false, delivery: false },
        });
        expect((await getPrefs(token)).body.data.preferences).toEqual({
            messages: false,
            bids: false,
            delivery: false,
        });
    });

    it("refuses empty, unknown, non-boolean and always-on kinds, and needs a signed-in session", async () => {
        const { token } = await makeUser();
        for (const body of [
            {},
            { messages: "no" },
            { payments: false },
            { messages: true, unknown: true },
        ]) {
            expect([JSON.stringify(body), (await patchPrefs(token, body)).status]).toEqual([
                JSON.stringify(body),
                400,
            ]);
        }
        expect(
            (
                await request(app)
                    .get(`${base}/notifications/preferences`)
                    .set("x-user-client-ip", "10.9.0.2")
            ).status,
        ).toBe(401);
    });

    it("keeps one customer's preferences away from another", async () => {
        const first = await makeUser();
        const second = await makeUser();
        await patchPrefs(first.token, { messages: false, bids: false, delivery: false });
        expect((await getPrefs(second.token)).body.data).toEqual({
            preferences: { messages: true, bids: true, delivery: true },
        });
        expect(await NotificationPreferenceModel.countDocuments({ userId: second.user._id })).toBe(
            0,
        );
    });

    it("stops muted optional categories at creation while mandatory notices always arrive", async () => {
        const muted = await makeUser();
        const other = await makeUser();
        await patchPrefs(muted.token, { messages: false, bids: false, delivery: false });

        await notice(muted.user.id as string, "message");
        await notice(muted.user.id as string, "market.bid_received");
        await notice(muted.user.id as string, "market.milestone_submitted");
        expect(await countNotices(muted.user._id, "message")).toBe(0);
        expect(await countNotices(muted.user._id, "market.bid_received")).toBe(0);
        expect(await countNotices(muted.user._id, "market.milestone_submitted")).toBe(0);

        for (const kind of [
            "money.review_reminder",
            "dispute.opened",
            "marketplace.warning",
            "verification.decided",
            "future.kind",
        ]) {
            await notice(muted.user.id as string, kind);
            expect(await countNotices(muted.user._id, kind)).toBe(1);
        }

        // Another user with no saved preferences still receives the notice by default.
        await notice(other.user.id as string, "message");
        expect(await countNotices(other.user._id, "message")).toBe(1);

        // Turning a category back on only affects future notices.
        await patchPrefs(muted.token, { messages: true });
        await notice(muted.user.id as string, "message");
        expect(await countNotices(muted.user._id, "message")).toBe(1);
    });
});
