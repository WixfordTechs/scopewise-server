import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Customer account status (M6-T08) against a real MongoDB replica set.
 *
 * The acceptance evidence for X-AUTH-05 (approved 2026-12-14): suspension is reversible, it requires
 * a reason, it is audited, the sessions end at once, and a suspended account cannot sign in.
 * Deletion is deliberately absent — DS-11 has not decided what an erasure must remove.
 */

const bff_secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Staff@123456";
const customer_password = "Client@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("customer-moderation");
    await Promise.all([
        AuditEventModel.init(),
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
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

const seedStaff = async (email: string, role: StaffRole) =>
    staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });

const signInStaff = async (email: string): Promise<string> => {
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const auth = (token: string) => ({ ...bff(), authorization: `Bearer ${token}` });

let sequence = 0;

const seedCustomer = async (
    overrides: Partial<UserDoc> & { role?: "client" | "agency" } = {},
): Promise<UserDoc> => {
    sequence += 1;
    const { role = "client", ...rest } = overrides;
    const user = await UserModel.create({
        email: `customer${sequence}@example.com`,
        name: `Customer ${sequence}`,
        status: "active",
        passwordHash: await hashPassword(customer_password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
        ...rest,
    });
    await UserRoleModel.create({ userId: user._id, role });
    return user;
};

describe("staff customer account management (M6-T08)", () => {
    it("lists and reads accounts for staff holding `moderate`", async () => {
        const support = await seedStaff("mod.support@example.com", "support");
        const token = await signInStaff(support.email);
        const customer = await seedCustomer({ role: "agency" });

        const list = await request(app)
            .get(`${prefix}/users?limit=50`)
            .set(auth(token))
            .expect(200);
        const row = list.body.data.items.find(
            (item: { id: string }) => item.id === customer._id.toString(),
        );
        expect(row).toMatchObject({ status: "active", roles: ["agency"], emailVerified: true });
        expect(list.body.data.viewer.role).toBe("support");

        const detail = await request(app)
            .get(`${prefix}/users/${customer._id.toString()}`)
            .set(auth(token))
            .expect(200);
        expect(detail.body.data.email).toBe(customer.email);
    });

    it("reads an agency profile through the one shared staff endpoint, including staff-only fields", async () => {
        const support = await seedStaff("mod.profile@example.com", "support");
        const token = await signInStaff(support.email);
        const agency = await seedCustomer({ role: "agency" });
        await AgencyProfileModel.create({
            userId: agency._id,
            version: 1,
            slug: "shared-read-studio",
            agencyName: "Shared Read Studio",
            rateRange: { minMinor: 100_000, maxMinor: 300_000 },
        });

        const res = await request(app)
            .get(`${prefix}/users/${agency._id.toString()}/agency-profile`)
            .set(auth(token))
            .expect(200);
        expect(res.body.data).toMatchObject({
            agencyName: "Shared Read Studio",
            rateRange: { minMinor: 100_000, maxMinor: 300_000 },
        });

        const client = await seedCustomer();
        await request(app)
            .get(`${prefix}/users/${client._id.toString()}/agency-profile`)
            .set(auth(token))
            .expect(404);
        const analyst = await signInStaff(
            (await seedStaff("mod.profile.analyst@example.com", "analyst")).email,
        );
        await request(app)
            .get(`${prefix}/users/${agency._id.toString()}/agency-profile`)
            .set(auth(analyst))
            .expect(403);
    });

    it("refuses the read and the write without `moderate`", async () => {
        const analyst = await seedStaff("mod.analyst@example.com", "analyst");
        const token = await signInStaff(analyst.email);
        const customer = await seedCustomer();

        await request(app).get(`${prefix}/users`).set(auth(token)).expect(403);
        const write = await request(app)
            .post(`${prefix}/users/${customer._id.toString()}/suspend`)
            .set(auth(token))
            .send({ reason: "Chargeback fraud pattern observed" })
            .expect(403);
        expect(write.body.error.code).toBe("FORBIDDEN");
    });

    it("suspends with a reason, ends the sessions at once and audits the decision", async () => {
        const support = await seedStaff("mod.suspend@example.com", "support");
        const staffToken = await signInStaff(support.email);
        const customer = await seedCustomer();

        // A live customer session, so the revocation is observable.
        const userSession = await UserSessionModel.create({
            userId: customer._id,
            tokenHash: "hash-moderation-1",
            persistent: false,
            lastSeenAt: new Date(),
            expiresAt: new Date(Date.now() + 3_600_000),
        });

        const res = await request(app)
            .post(`${prefix}/users/${customer._id.toString()}/suspend`)
            .set(auth(staffToken))
            .send({ reason: "Abusive messages to an agency" })
            .expect(200);

        expect(res.body.data.status).toBe("suspended");
        expect(res.body.data.suspendedAt).toBeTruthy();
        expect(res.body.data.suspensionReason).toBe("Abusive messages to an agency");

        const after = await UserSessionModel.findById(userSession._id).exec();
        expect(after?.revokedAt).toBeTruthy();
        expect(after?.revokeReason).toBe("suspended");

        const event = await AuditEventModel.findOne({
            event: "user.suspended",
            targetId: customer._id.toString(),
        }).exec();
        expect(event?.targetType).toBe("user");
        expect(event?.metadata).toMatchObject({
            fromStatus: "active",
            toStatus: "suspended",
            revokedSessions: 1,
            reason: "Abusive messages to an agency",
        });
    });

    it("blocks sign-in for a suspended account", async () => {
        const support = await seedStaff("mod.login@example.com", "support");
        const staffToken = await signInStaff(support.email);
        const customer = await seedCustomer();

        await request(app)
            .post(`${prefix}/users/${customer._id.toString()}/suspend`)
            .set(auth(staffToken))
            .send({ reason: "Confirmed payment fraud" })
            .expect(200);

        const signIn = await request(app)
            .post("/api/v1/auth/login")
            .set({ "x-user-bff-key": "test-user-bff-secret-0123456789-abcdef" })
            .send({ email: customer.email, password: customer_password });
        // The approved policy is "cannot log in"; the API must not reveal why to an anonymous caller.
        expect(signIn.status).toBe(401);
    });

    it("is a one-way edge: suspending twice is a conflict, and reinstating restores the account", async () => {
        const admin = await seedStaff("mod.admin@example.com", "admin");
        const token = await signInStaff(admin.email);
        const customer = await seedCustomer();

        const url = `${prefix}/users/${customer._id.toString()}`;
        await request(app)
            .post(`${url}/suspend`)
            .set(auth(token))
            .send({ reason: "Duplicate accounts on one device" })
            .expect(200);

        const again = await request(app)
            .post(`${url}/suspend`)
            .set(auth(token))
            .send({ reason: "Duplicate accounts on one device" })
            .expect(409);
        expect(again.body.error.code).toBe("CONFLICT");

        const reinstated = await request(app)
            .post(`${url}/reinstate`)
            .set(auth(token))
            .send({ reason: "Appeal accepted; identity verified" })
            .expect(200);
        expect(reinstated.body.data.status).toBe("active");
        expect(reinstated.body.data.suspendedAt).toBeNull();
        expect(reinstated.body.data.suspensionReason).toBeNull();

        const event = await AuditEventModel.findOne({
            event: "user.reinstated",
            targetId: customer._id.toString(),
        }).exec();
        expect(event?.metadata).toMatchObject({
            fromStatus: "suspended",
            toStatus: "active",
            reason: "Appeal accepted; identity verified",
        });

        await request(app)
            .post(`${url}/reinstate`)
            .set(auth(token))
            .send({ reason: "Appeal accepted; identity verified" })
            .expect(409);
    });

    it("returns an unverified account to `pending`, never straight to active", async () => {
        const admin = await seedStaff("mod.unverified@example.com", "admin");
        const token = await signInStaff(admin.email);
        const customer = await seedCustomer({ status: "pending", emailVerifiedAt: undefined });

        const url = `${prefix}/users/${customer._id.toString()}`;
        await request(app)
            .post(`${url}/suspend`)
            .set(auth(token))
            .send({ reason: "Sign-up abuse from a known host" })
            .expect(200);
        const reinstated = await request(app)
            .post(`${url}/reinstate`)
            .set(auth(token))
            .send({ reason: "Host cleared after review" })
            .expect(200);

        expect(reinstated.body.data.status).toBe("pending");
        expect(reinstated.body.data.emailVerified).toBe(false);
    });

    it("requires a reason and refuses an erased account", async () => {
        const admin = await seedStaff("mod.reason@example.com", "admin");
        const token = await signInStaff(admin.email);
        const customer = await seedCustomer();
        const url = `${prefix}/users/${customer._id.toString()}`;

        const noReason = await request(app)
            .post(`${url}/suspend`)
            .set(auth(token))
            .send({ reason: "" })
            .expect(400);
        expect(noReason.body.error.code).toBe("VALIDATION_FAILED");

        const erased = await seedCustomer({
            status: "deleted",
            erasedAt: new Date(),
            email: "erased@example.com",
        });
        const refused = await request(app)
            .post(`${prefix}/users/${erased._id.toString()}/suspend`)
            .set(auth(token))
            .send({ reason: "Should not be possible" })
            .expect(409);
        expect(refused.body.error.message).toMatch(/erased/);
    });

    it("pages with a cursor and filters by status", async () => {
        const admin = await seedStaff("mod.paging@example.com", "admin");
        const token = await signInStaff(admin.email);

        await seedCustomer({ email: "page-one@example.com" });
        await seedCustomer({ email: "page-two@example.com" });
        const suspended = await seedCustomer({ email: "page-susp@example.com" });
        await request(app)
            .post(`${prefix}/users/${suspended._id.toString()}/suspend`)
            .set(auth(token))
            .send({ reason: "Paging fixture suspension" })
            .expect(200);

        const first = await request(app)
            .get(`${prefix}/users?status=suspended&limit=1`)
            .set(auth(token))
            .expect(200);
        expect(first.body.data.items).toHaveLength(1);
        expect(first.body.data.items[0].email).toBe("page-susp@example.com");

        const filtered = await request(app)
            .get(`${prefix}/users?q=page-one&limit=10`)
            .set(auth(token))
            .expect(200);
        expect(filtered.body.data.items.map((row: { email: string }) => row.email)).toEqual([
            "page-one@example.com",
        ]);
    });

    it("erases an account for `moderate` with a reason, audits the staff decision, and refuses a repeat", async () => {
        const support = await seedStaff("mod.delete@example.com", "support");
        const token = await signInStaff(support.email);
        const customer = await seedCustomer();
        await UserSessionModel.create({
            userId: customer._id,
            tokenHash: "delete-test-session-hash-0001",
            persistent: false,
            lastSeenAt: new Date(),
            expiresAt: new Date(Date.now() + 3_600_000),
        });
        const url = `${prefix}/users/${customer._id.toString()}/delete`;

        const res = await request(app)
            .post(url)
            .set(auth(token))
            .send({ reason: "Verified fraud report" })
            .expect(200);
        expect(res.body.data).toMatchObject({
            status: "deleted",
            name: "Deleted user",
            roles: [],
        });
        expect(res.body.data.email).toContain("@erased.invalid");

        // DS-11: the account is anonymised, its sessions are gone, and the staff decision is audited with its reason.
        expect(await UserSessionModel.countDocuments({ userId: customer._id })).toBe(0);
        const event = await AuditEventModel.findOne({
            event: "user.deleted_by_staff",
            targetId: customer._id.toString(),
        }).exec();
        expect(event?.actorId?.toString()).toBe(support._id.toString());
        expect(event?.metadata).toMatchObject({ reason: "Verified fraud report" });
        expect(
            await AuditEventModel.countDocuments({
                event: "user.account_erased",
                targetId: customer._id.toString(),
            }),
        ).toBe(1);

        // Erasing twice is a conflict, never a second erase.
        const again = await request(app)
            .post(url)
            .set(auth(token))
            .send({ reason: "Verified fraud report" })
            .expect(409);
        expect(again.body.error.code).toBe("CONFLICT");

        // A reason is required, and a role without `moderate` is refused.
        const second = await seedCustomer();
        await request(app)
            .post(`${prefix}/users/${second._id.toString()}/delete`)
            .set(auth(token))
            .send({ reason: "x" })
            .expect(400);
        const analyst = await seedStaff("mod.delete.analyst@example.com", "analyst");
        const analystToken = await signInStaff(analyst.email);
        await request(app)
            .post(`${prefix}/users/${second._id.toString()}/delete`)
            .set(auth(analystToken))
            .send({ reason: "Verified fraud report" })
            .expect(403);
    });
});
