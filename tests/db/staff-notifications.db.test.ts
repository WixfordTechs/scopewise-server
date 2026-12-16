import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { StaffNotificationModel } from "@modules/notifications/models/staff-notification.model.js";
import { ReviewModel, type ReviewDoc } from "@modules/review/models/review.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Staff in-app notifications (M4-T04) against a real MongoDB replica set.
 *
 * Evidence for X-NOT-01 (in-app bell, per-user read state) and N-NOT-02 (which events create a
 * row): the producers run inside the business transaction, so a notification exists if and only if
 * the change committed, and nobody can read or change another member's bell.
 */

const bff_secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;
let sequence = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("staff-notifications");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        StaffNotificationModel.init(),
        ReviewModel.init(),
        IdempotencyModel.init(),
        AuditEventModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": bff_secret,
    "x-staff-client-ip": `10.7.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const seedStaff = async (role: StaffRole, label = role) => {
    sequence += 1;
    return staffRepository.create({
        email: `notif.${label}.${sequence}@example.com`,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });
};

const signIn = async (email: string): Promise<string> => {
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const auth = (token: string) => ({ ...bff(), authorization: `Bearer ${token}` });

const seedNotification = (recipientId: string, overrides: Record<string, unknown> = {}) => {
    sequence += 1;
    return StaffNotificationModel.create({
        recipientId: new Types.ObjectId(recipientId),
        title: `Notice ${sequence}`,
        subtitle: "",
        icon: "queue",
        tone: "blue",
        href: "/queue",
        ...overrides,
    });
};

const seedReview = async (): Promise<ReviewDoc> => {
    sequence += 1;
    const created = await ReviewModel.create({
        reference: `R-${5000 + sequence}`,
        status: "open",
        version: 1,
        type: "scope",
        confidence: 62,
        language: "en",
        brief: "A booking platform.",
        clientSnapshot: { name: `Client ${sequence}`, company: `Company ${sequence}` },
        projectSnapshot: { title: `Project ${sequence}` },
        items: [
            {
                itemId: "item-1",
                featureKey: "base",
                name: "Accounts",
                status: "confirmed",
                hours: { o: 40, m: 60, p: 90 },
            },
        ],
        openQuestions: [],
        answeredQuestions: [],
        note: "",
        estimate: { buildHours: 60, lowMinor: 210_000, highMinor: 320_000, currency: "BDT" },
        createdBy: new Types.ObjectId(),
    });
    return created.toObject() as ReviewDoc;
};

describe("GET /staff/notifications", () => {
    it("serves only the caller's own rows, newest first, with a true unread count", async () => {
        const me = await seedStaff("analyst");
        const other = await seedStaff("analyst");
        await seedNotification(me._id.toString(), { title: "older" });
        await seedNotification(me._id.toString(), {
            title: "read one",
            readAt: new Date(),
        });
        await seedNotification(other._id.toString(), { title: "not mine" });
        await seedNotification(me._id.toString(), { title: "newest" });
        const token = await signIn(me.email);

        const res = await request(app).get(`${prefix}/notifications`).set(auth(token)).expect(200);

        expect(res.body.data.available).toBe(true);
        expect(res.body.data.items.map((item: { title: string }) => item.title)).toEqual([
            "newest",
            "read one",
            "older",
        ]);
        expect(res.body.data.unreadCount).toBe(2);
        expect(res.body.data.items[1].read).toBe(true);
    });

    it("pages with a cursor without repeating or skipping a row, and counts beyond the page", async () => {
        const me = await seedStaff("admin");
        for (let i = 0; i < 5; i += 1) await seedNotification(me._id.toString());
        const token = await signIn(me.email);

        const first = await request(app)
            .get(`${prefix}/notifications?limit=2`)
            .set(auth(token))
            .expect(200);
        expect(first.body.data.items).toHaveLength(2);
        expect(first.body.data.meta.hasNext).toBe(true);
        expect(first.body.data.unreadCount).toBe(5);

        const seen = new Set<string>(first.body.data.items.map((i: { id: string }) => i.id));
        let cursor = first.body.data.meta.cursor as string;
        let hasNext = true;
        while (hasNext) {
            const page = await request(app)
                .get(`${prefix}/notifications?limit=2&cursor=${encodeURIComponent(cursor)}`)
                .set(auth(token))
                .expect(200);
            for (const item of page.body.data.items as { id: string }[]) {
                expect(seen.has(item.id)).toBe(false);
                seen.add(item.id);
            }
            hasNext = page.body.data.meta.hasNext as boolean;
            cursor = page.body.data.meta.cursor as string;
        }
        expect(seen.size).toBe(5);
    });

    it("rejects a malformed cursor and requires a session", async () => {
        const me = await seedStaff("support");
        const token = await signIn(me.email);

        const bad = await request(app)
            .get(`${prefix}/notifications?cursor=not-a-cursor`)
            .set(auth(token));
        expect(bad.status).toBe(400);

        const noSession = await request(app).get(`${prefix}/notifications`).set(bff());
        expect(noSession.status).toBe(401);
    });
});

describe("read state (X-NOT-01)", () => {
    it("marks one row read, keeps the earliest timestamp on a repeat, and updates the count", async () => {
        const me = await seedStaff("analyst");
        const a = await seedNotification(me._id.toString());
        await seedNotification(me._id.toString());
        const token = await signIn(me.email);

        const first = await request(app)
            .patch(`${prefix}/notifications/${a._id.toString()}/read`)
            .set(auth(token))
            .expect(200);
        expect(first.body.data).toEqual({ id: a._id.toString(), read: true, unreadCount: 1 });

        const stamp = (await StaffNotificationModel.findById(a._id).exec())?.readAt;
        const again = await request(app)
            .patch(`${prefix}/notifications/${a._id.toString()}/read`)
            .set(auth(token))
            .expect(200);
        expect(again.body.data.unreadCount).toBe(1);
        expect((await StaffNotificationModel.findById(a._id).exec())?.readAt).toEqual(stamp);
    });

    it("answers 404 for another member's row and changes nothing", async () => {
        const me = await seedStaff("analyst");
        const other = await seedStaff("analyst");
        const theirs = await seedNotification(other._id.toString());
        const token = await signIn(me.email);

        const res = await request(app)
            .patch(`${prefix}/notifications/${theirs._id.toString()}/read`)
            .set(auth(token));
        expect(res.status).toBe(404);
        expect((await StaffNotificationModel.findById(theirs._id).exec())?.readAt).toBeUndefined();

        const missing = await request(app)
            .patch(`${prefix}/notifications/${new Types.ObjectId().toString()}/read`)
            .set(auth(token));
        expect(missing.status).toBe(404);
        const malformed = await request(app)
            .patch(`${prefix}/notifications/nope/read`)
            .set(auth(token));
        expect(malformed.status).toBe(404);
    });

    it("read-all touches only the caller's unread rows and is repeatable", async () => {
        const me = await seedStaff("admin");
        const other = await seedStaff("admin");
        await seedNotification(me._id.toString());
        await seedNotification(me._id.toString());
        await seedNotification(me._id.toString(), { readAt: new Date() });
        const theirs = await seedNotification(other._id.toString());
        const token = await signIn(me.email);

        const first = await request(app)
            .post(`${prefix}/notifications/read-all`)
            .set(auth(token))
            .expect(200);
        expect(first.body.data).toEqual({ updated: 2, unreadCount: 0 });

        const second = await request(app)
            .post(`${prefix}/notifications/read-all`)
            .set(auth(token))
            .expect(200);
        expect(second.body.data).toEqual({ updated: 0, unreadCount: 0 });

        expect((await StaffNotificationModel.findById(theirs._id).exec())?.readAt).toBeUndefined();
    });
});

describe("producers (N-NOT-02)", () => {
    it("tells the new owner when a review is assigned to them, and nobody else", async () => {
        const admin = await seedStaff("admin");
        const analyst = await seedStaff("analyst");
        const bystander = await seedStaff("analyst");
        const review = await seedReview();
        const token = await signIn(admin.email);

        await request(app)
            .patch(`${prefix}/reviews/${review._id.toString()}`)
            .set(auth(token))
            .send({ version: 1, ownerId: analyst._id.toString() })
            .expect(200);

        const rows = await StaffNotificationModel.find({
            recipientId: analyst._id,
        }).exec();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            title: `Review ${review.reference} was assigned to you`,
            href: `/queue?drawer=review&id=${review._id.toString()}`,
        });
        // No customer text travels into the bell.
        const shown = `${rows[0]?.title ?? ""} ${rows[0]?.subtitle ?? ""}`;
        expect(shown).not.toContain(review.projectSnapshot.title);
        expect(await StaffNotificationModel.countDocuments({ recipientId: bystander._id })).toBe(0);
        expect(await StaffNotificationModel.countDocuments({ recipientId: admin._id })).toBe(0);
    });

    it("stays silent when someone assigns a review to themselves", async () => {
        const admin = await seedStaff("admin");
        const review = await seedReview();
        const token = await signIn(admin.email);

        await request(app)
            .patch(`${prefix}/reviews/${review._id.toString()}`)
            .set(auth(token))
            .send({ version: 1, ownerId: admin._id.toString() })
            .expect(200);

        expect(await StaffNotificationModel.countDocuments({ recipientId: admin._id })).toBe(0);
    });

    it("tells a staff member about their own role change, suspension and reactivation", async () => {
        const admin = await seedStaff("admin");
        const member = await seedStaff("support");
        const token = await signIn(admin.email);

        await request(app)
            .patch(`${prefix}/members/${member._id.toString()}/role`)
            .set(auth(token))
            .send({ role: "analyst" })
            .expect(200);
        await request(app)
            .post(`${prefix}/members/${member._id.toString()}/suspend`)
            .set(auth(token))
            .send({})
            .expect(200);
        await request(app)
            .post(`${prefix}/members/${member._id.toString()}/reactivate`)
            .set(auth(token))
            .send({})
            .expect(200);

        const rows = await StaffNotificationModel.find({ recipientId: member._id })
            .sort({ createdAt: 1, _id: 1 })
            .exec();
        expect(rows.map((row) => row.title)).toEqual([
            "Your role is now Analyst",
            "Your account was suspended",
            "Your account was reactivated",
        ]);
        expect(await StaffNotificationModel.countDocuments({ recipientId: admin._id })).toBe(0);
    });

    it("writes no notification when the change is refused", async () => {
        const admin = await seedStaff("admin");
        const token = await signIn(admin.email);
        const before = await StaffNotificationModel.estimatedDocumentCount();

        // Changing your own role is refused, so no row may appear for anyone.
        const refused = await request(app)
            .patch(`${prefix}/members/${admin._id.toString()}/role`)
            .set(auth(token))
            .send({ role: "analyst" });
        expect(refused.status).toBeGreaterThanOrEqual(400);

        expect(await StaffNotificationModel.estimatedDocumentCount()).toBe(before);
    });
});
