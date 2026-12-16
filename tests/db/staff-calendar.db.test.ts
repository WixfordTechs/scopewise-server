import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { CalendarSettingsModel } from "@modules/calendar/models/calendar-settings.model.js";
import { calendarService } from "@modules/calendar/services/calendar.service.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * The platform business calendar (M4-T10, N-CAL-01) against a real MongoDB replica set.
 *
 * Evidence that the approved default is served until something is saved, that a save is a
 * versioned compare-and-set with its audit event in the same transaction, that only `settings`
 * (admin) may touch it, and that the live calendar drives the clock.
 */

const bff_secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;
let sequence = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("staff-calendar");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        CalendarSettingsModel.init(),
        IdempotencyModel.init(),
        AuditEventModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

// Each case starts from "nothing was ever saved", so the cases do not depend on their order.
beforeEach(async () => {
    await CalendarSettingsModel.deleteMany({});
    await AuditEventModel.deleteMany({ event: "settings.calendar_updated" }).catch(() => undefined);
});

const bff = () => ({
    "x-staff-bff-key": bff_secret,
    "x-staff-client-ip": `10.6.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const seedStaff = async (role: StaffRole) => {
    sequence += 1;
    return staffRepository.create({
        email: `calendar.${role}.${sequence}@example.com`,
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

let keyCounter = 0;
const auth = (token: string, withKey = false) => ({
    ...bff(),
    authorization: `Bearer ${token}`,
    ...(withKey && { "idempotency-key": `calendar-key-${++keyCounter}` }),
});

const body = (overrides: Record<string, unknown> = {}) => ({
    timeZone: "Asia/Dhaka",
    workingDays: [6, 0, 1, 2, 3, 4],
    dayStartMinute: 540,
    dayEndMinute: 1080,
    holidays: [],
    version: 0,
    ...overrides,
});

describe("business calendar (M4-T10, N-CAL-01)", () => {
    it("serves the approved default until something is saved", async () => {
        const admin = await seedStaff("admin");
        const token = await signIn(admin.email);

        const res = await request(app)
            .get(`${prefix}/settings/calendar`)
            .set(auth(token))
            .expect(200);

        expect(res.body.data).toEqual({
            timeZone: "Asia/Dhaka",
            workingDays: [6, 0, 1, 2, 3, 4],
            dayStartMinute: 540,
            dayEndMinute: 1080,
            holidays: [],
            version: 0,
            isDefault: true,
            updatedAt: null,
            updatedBy: null,
        });
    });

    it("saves with a version, audits it, and then serves what was saved", async () => {
        const admin = await seedStaff("admin");
        const token = await signIn(admin.email);

        const saved = await request(app)
            .patch(`${prefix}/settings/calendar`)
            .set(auth(token, true))
            .send(
                body({
                    holidays: [{ date: "2026-12-16", label: "Victory Day" }],
                    dayEndMinute: 1020,
                }),
            )
            .expect(200);

        expect(saved.body.data).toMatchObject({
            version: 1,
            isDefault: false,
            dayEndMinute: 1020,
            holidays: [{ date: "2026-12-16", label: "Victory Day" }],
            updatedBy: { id: admin._id.toString() },
        });

        const events = await AuditEventModel.find({ event: "settings.calendar_updated" }).exec();
        expect(events).toHaveLength(1);
        expect(events[0]?.actorId?.toString()).toBe(admin._id.toString());
        expect(events[0]?.metadata).toMatchObject({
            changedFields: ["dayEndMinute", "holidays"],
            fromVersion: 0,
            version: 1,
        });

        const read = await request(app)
            .get(`${prefix}/settings/calendar`)
            .set(auth(token))
            .expect(200);
        expect(read.body.data.version).toBe(1);
        expect(read.body.data.holidays).toHaveLength(1);
    });

    it("refuses a stale version and a save that changes nothing", async () => {
        const admin = await seedStaff("admin");
        const token = await signIn(admin.email);

        // The first save may pin the defaults explicitly: it is a decision to stop depending on them.
        const first = await request(app)
            .patch(`${prefix}/settings/calendar`)
            .set(auth(token, true))
            .send(body())
            .expect(200);
        expect(first.body.data).toMatchObject({ version: 1, isDefault: false });

        const stale = await request(app)
            .patch(`${prefix}/settings/calendar`)
            .set(auth(token, true))
            .send(body({ version: 0, dayStartMinute: 600 }));
        expect(stale.status).toBe(409);
        expect(stale.body.error.code).toBe("VERSION_CONFLICT");

        const unchanged = await request(app)
            .patch(`${prefix}/settings/calendar`)
            .set(auth(token, true))
            .send(body({ version: 1 }));
        expect(unchanged.status).toBe(412);
        expect((await calendarService.snapshot()).version).toBe(1);
    });

    it("lets two simultaneous first saves produce exactly one winner", async () => {
        const admin = await seedStaff("admin");
        const token = await signIn(admin.email);

        const results = await Promise.all(
            [540, 570].map((dayStartMinute) =>
                request(app)
                    .patch(`${prefix}/settings/calendar`)
                    .set(auth(token, true))
                    .send(body({ dayStartMinute })),
            ),
        );

        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(await CalendarSettingsModel.countDocuments({})).toBe(1);
        expect((await calendarService.snapshot()).version).toBe(1);
    });

    it("replays a retried save with the same key instead of conflicting with itself", async () => {
        const admin = await seedStaff("admin");
        const token = await signIn(admin.email);
        const current = await calendarService.snapshot();
        const headers = { ...auth(token), "idempotency-key": "calendar-replay-1" };
        const payload = body({ version: current.version, dayStartMinute: 630 });

        const first = await request(app)
            .patch(`${prefix}/settings/calendar`)
            .set(headers)
            .send(payload)
            .expect(200);
        const replay = await request(app)
            .patch(`${prefix}/settings/calendar`)
            .set(headers)
            .send(payload)
            .expect(200);

        expect(replay.body.data.version).toBe(first.body.data.version);
        expect((await calendarService.snapshot()).version).toBe(first.body.data.version);
    });

    it("requires an Idempotency-Key and a valid body", async () => {
        const admin = await seedStaff("admin");
        const token = await signIn(admin.email);

        const noKey = await request(app)
            .patch(`${prefix}/settings/calendar`)
            .set(auth(token))
            .send(body());
        expect(noKey.status).toBe(400);

        for (const invalid of [
            { timeZone: "Mars/Olympus" },
            { workingDays: [] },
            { dayStartMinute: 1080, dayEndMinute: 540 },
            { holidays: [{ date: "2026-02-30", label: "x" }] },
        ]) {
            const res = await request(app)
                .patch(`${prefix}/settings/calendar`)
                .set(auth(token, true))
                .send(body(invalid));
            expect(res.status).toBe(400);
            expect(res.body.error.code).toBe("VALIDATION_FAILED");
        }
    });

    it("is for the settings holder only: other roles and signed-out callers are refused", async () => {
        for (const role of ["analyst", "finance", "support"] as const) {
            const member = await seedStaff(role);
            const token = await signIn(member.email);
            const read = await request(app).get(`${prefix}/settings/calendar`).set(auth(token));
            const write = await request(app)
                .patch(`${prefix}/settings/calendar`)
                .set(auth(token, true))
                .send(body({ version: 99 }));
            expect([role, read.status, write.status]).toEqual([role, 403, 403]);
        }
        expect((await request(app).get(`${prefix}/settings/calendar`).set(bff())).status).toBe(401);
    });

    it("feeds the clock: a saved holiday moves the next business instant", async () => {
        // Thursday 2026-12-17 17:00 Dhaka + 2 h. Default calendar: 1 h Thursday, Friday weekend → Saturday 10:00.
        const from = new Date("2026-12-17T11:00:00Z");
        const before = await calendarService.addBusinessMinutes(from, 120);

        const admin = await seedStaff("admin");
        const token = await signIn(admin.email);
        const current = await calendarService.snapshot();
        await request(app)
            .patch(`${prefix}/settings/calendar`)
            .set(auth(token, true))
            .send({
                timeZone: current.timeZone,
                workingDays: current.workingDays,
                dayStartMinute: 540,
                dayEndMinute: 1080,
                holidays: [{ date: "2026-12-19", label: "Test closure" }],
                version: current.version,
            })
            .expect(200);

        const after = await calendarService.addBusinessMinutes(from, 120);
        expect(before.toISOString()).toBe("2026-12-19T04:00:00.000Z");
        expect(after.toISOString()).toBe("2026-12-20T04:00:00.000Z");
        expect(
            await calendarService.businessMinutesBetween(from, new Date("2026-12-20T04:00:00Z")),
        ).toBe(120);
    });
});
