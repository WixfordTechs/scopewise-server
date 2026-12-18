import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { AgencyMemberModel } from "@modules/profile/models/agency-member.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { AgencyRateCardModel } from "@modules/rates/models/agency-rate-card.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * The agency-owned rate card (N-RATE-02, owner option A): versioned, BDT, five roles, visible to the agency and
 * to staff who vet it, never to another agency or a client.
 */

const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const staff_bff = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Agency@123456";
const userPrefix = "/api/v1/auth";
const staffPrefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let sequence = 0;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("agency-rate-card");
    await Promise.all([
        AuditEventModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        AgencyProfileModel.init(),
        AgencyMemberModel.init(),
        AgencyRateCardModel.init(),
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const userBff = () => ({ "x-user-bff-key": user_bff });
const staffBff = () => ({
    "x-staff-bff-key": staff_bff,
    "x-staff-client-ip": `10.9.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const seedUser = async (role: "client" | "agency"): Promise<UserDoc> => {
    sequence += 1;
    const user = await UserModel.create({
        email: `rates${sequence}@example.com`,
        name: `Rates ${sequence}`,
        status: "active",
        passwordHash: await hashPassword(password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    return user;
};

const signIn = async (email: string): Promise<string> => {
    const res = await request(app)
        .post(`${userPrefix}/login`)
        .set(userBff())
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const auth = (token: string) => ({ ...userBff(), authorization: `Bearer ${token}` });

const seedAgency = async (name: string) => {
    const owner = await seedUser("agency");
    const token = await signIn(owner.email);
    await request(app)
        .patch(`${userPrefix}/profile/agency`)
        .set(auth(token))
        .send({ agencyName: name })
        .expect(200);
    return { owner, token };
};

const staffToken = async (role: StaffRole): Promise<string> => {
    sequence += 1;
    const staff = await staffRepository.create({
        email: `rates.staff.${role}.${sequence}@example.com`,
        role,
        status: "active",
        passwordHash: await hashPassword("Admin@123456"),
    });
    const res = await request(app)
        .post(`${staffPrefix}/auth/login`)
        .set(staffBff())
        .send({ email: staff.email, password: "Admin@123456" });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const rates = (overrides: Record<string, number> = {}) => ({
    ux: 250_000,
    fe: 300_000,
    be: 320_000,
    mob: 0,
    qa: 180_000,
    ...overrides,
});

const save = (token: string, version: number, body: Record<string, number> = rates()) =>
    request(app)
        .patch(`${userPrefix}/profile/agency/rates`)
        .set(auth(token))
        .send({ version, rates: body });

describe("agency rate card (N-RATE-02)", () => {
    it("starts empty, then each save is the next immutable version", async () => {
        const { token } = await seedAgency("Northstar Labs");

        const empty = await request(app)
            .get(`${userPrefix}/profile/agency/rates`)
            .set(auth(token))
            .expect(200);
        expect(empty.body.data).toMatchObject({
            currency: "BDT",
            version: 0,
            current: null,
            history: [],
        });

        const first = await save(token, 0).expect(200);
        expect(first.body.data).toMatchObject({
            version: 1,
            current: { rates: { be: 320_000, mob: 0 } },
        });

        const second = await save(token, 1, rates({ be: 350_000 })).expect(200);
        expect(second.body.data.version).toBe(2);
        expect(second.body.data.history.map((h: { version: number }) => h.version)).toEqual([2, 1]);
        // Version 1 is untouched: a bid that cited it can still be explained.
        expect(second.body.data.history[1].rates.be).toBe(320_000);
        expect(await AgencyRateCardModel.countDocuments()).toBe(2);
        expect(
            await AuditEventModel.countDocuments({ event: "user.agency_rates_updated" }),
        ).toBeGreaterThanOrEqual(2);
    });

    it("refuses a stale version, a card with no rate, and a typo-sized rate", async () => {
        const { token } = await seedAgency("Stale Studio");
        await save(token, 0).expect(200);

        await save(token, 0).expect(409);
        await save(token, 1, { ux: 0, fe: 0, be: 0, mob: 0, qa: 0 }).expect(400);
        await save(token, 1, rates({ fe: 10_000_001 })).expect(400);
        await save(token, 1, rates({ fe: 1.5 })).expect(400);
    });

    it("lets a member read but only an owner or manager save", async () => {
        const { owner, token } = await seedAgency("Team Rates");
        await save(token, 0).expect(200);

        const member = await seedUser("agency");
        const memberToken = await signIn(member.email);
        const invited = await request(app)
            .post(`${userPrefix}/profile/agency/members`)
            .set(auth(token))
            .send({ email: member.email, role: "member" })
            .expect(200);
        await request(app)
            .post(`${userPrefix}/profile/memberships/invitations/${invited.body.data.id}/accept`)
            .set(auth(memberToken))
            .expect(200);

        const read = await request(app)
            .get(`${userPrefix}/profile/agency/rates`)
            .set(auth(memberToken))
            .expect(200);
        expect(read.body.data.version).toBe(1);
        await save(memberToken, 1, rates({ ux: 1 })).expect(403);
        expect(owner.email).toBeTruthy();
    });

    it("keeps one agency's card from another agency and from a client", async () => {
        const a = await seedAgency("Agency A");
        const b = await seedAgency("Agency B");
        await save(a.token, 0).expect(200);

        const other = await request(app)
            .get(`${userPrefix}/profile/agency/rates`)
            .set(auth(b.token))
            .expect(200);
        expect(other.body.data).toMatchObject({ version: 0, current: null });

        const client = await seedUser("client");
        await request(app)
            .get(`${userPrefix}/profile/agency/rates`)
            .set(auth(await signIn(client.email)))
            .expect(403);
    });

    it("lets staff who vet read an agency's card, and keeps everyone else out", async () => {
        const { owner, token } = await seedAgency("Visible To Vetting");
        await save(token, 0).expect(200);

        const path = `${staffPrefix}/agencies/${owner._id.toString()}/rates`;
        const analyst = await staffToken("analyst");
        const res = await request(app)
            .get(path)
            .set({ ...staffBff(), authorization: `Bearer ${analyst}` })
            .expect(200);
        expect(res.body.data).toMatchObject({ version: 1, currency: "BDT" });

        const support = await staffToken("support");
        await request(app)
            .get(path)
            .set({ ...staffBff(), authorization: `Bearer ${support}` })
            .expect(403);
        await request(app)
            .get(`${staffPrefix}/agencies/not-an-id/rates`)
            .set({ ...staffBff(), authorization: `Bearer ${analyst}` })
            .expect(400);
    });
});
