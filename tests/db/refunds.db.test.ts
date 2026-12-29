import type { Express } from "express";
import { Types, type ClientSession } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { userSessionService } from "@modules/user-auth/services/user-session.service.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { FeeVersionModel } from "@modules/money/models/fee-version.model.js";
import { InvoiceModel } from "@modules/money/models/invoice.model.js";
import { InvoiceSequenceModel } from "@modules/money/models/invoice-sequence.model.js";
import { MoneyLockModel } from "@modules/money/models/money-lock.model.js";
import { RefundModel } from "@modules/money/models/refund.model.js";
import { feeService } from "@modules/money/services/fee.service.js";
import { ledgerService } from "@modules/money/services/ledger.service.js";
import { moneyService } from "@modules/money/services/money.service.js";
import { refundService } from "@modules/money/services/refund.service.js";
import { hashPassword } from "@shared/security/password.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { connectIsolatedDb } from "./helpers.js";

const user_bff = process.env.USER_BFF_SECRET ?? "";
const staff_bff = process.env.STAFF_BFF_SECRET ?? "";
const password = "Test-Password-1!";
const user_prefix = "/api/v1/auth";
const staff_prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let seq = 0;
let refSeq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("refunds");
    await Promise.all([
        AuditEventModel.init(),
        OutboxModel.init(),
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        AgencyProfileModel.init(),
        ProjectModel.init(),
        MilestoneModel.init(),
        FundModel.init(),
        LedgerEntryModel.init(),
        FeeVersionModel.init(),
        InvoiceModel.init(),
        InvoiceSequenceModel.init(),
        MoneyLockModel.init(),
        RefundModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const userHeaders = (token?: string) => ({
    "x-user-bff-key": user_bff,
    "x-user-client-ip": "127.0.0.1",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
});
const staffHeaders = (token?: string, withKey = false) => ({
    "x-staff-bff-key": staff_bff,
    "x-staff-client-ip": "10.10.10.10",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(withKey
        ? { "idempotency-key": `7a1b3c4d-3333-4444-8555-${String(++seq).padStart(12, "0")}` }
        : {}),
});

const staffToken = async (role: StaffRole): Promise<string> => {
    const email = `rf${++seq}@example.test`;
    await staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });
    const res = await request(app)
        .post(`${staff_prefix}/auth/login`)
        .set(staffHeaders())
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const person = async (role: "client" | "agency", name: string) => {
    const user = await UserModel.create({
        email: `rf${++seq}@example.com`,
        name,
        status: "active",
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    if (role === "agency") {
        await AgencyProfileModel.create({
            userId: user._id,
            slug: `rf-agency-${seq}`,
            agencyName: name,
            tier: "listed",
        });
    }
    const issued = await userSessionService.create(user, true);
    const bearer = issued.token;
    return { id: user._id.toString(), user, bearer };
};

const inTx = <T>(work: (s: ClientSession) => Promise<T>) => withTransaction(work);

/** A funded milestone whose money is still held, ready for a refund request. */
const funded = async (amountMinor = 10_000_000) => {
    const client = await person("client", "Refund Client");
    const agency = await person("agency", "Refund Studio");
    const project = await ProjectModel.create({
        clientId: client.user._id,
        agencyId: agency.user._id,
        title: "Refund project",
        budgetMinor: amountMinor * 2,
        status: "published",
    });
    const milestone = await MilestoneModel.create({
        projectId: project._id,
        number: 1,
        scope: "MVP",
        amountMinor,
        state: "in_progress",
    });
    const fundId = await inTx((s) =>
        moneyService.recordFunding(
            { milestoneId: milestone.id, partnerRef: `RF-${++refSeq}`, via: "bKash" },
            s,
        ),
    );
    return { client, agency, project, milestone, fundId };
};

const idem = (): string => `8b2c4d5e-4444-4555-8666-${String(++seq).padStart(12, "0")}`;

const requestRefund = (bearer: string, milestoneId: string, amountMinor: number) =>
    request(app)
        .post(`${user_prefix}/market/milestones/${milestoneId}/refund-requests`)
        .set({ ...userHeaders(bearer), "idempotency-key": idem() })
        .send({ amountMinor, reason: "The milestone was not started as agreed." });

const staffPost = (bearer: string, path: string, body: object = {}) =>
    request(app).post(`${staff_prefix}${path}`).set(staffHeaders(bearer, true)).send(body);

describe("client refund requests (F-06)", () => {
    it("lets a client request a partial refund, validates the amount, and blocks a duplicate request", async () => {
        const { client, milestone, fundId } = await funded();
        await inTx((s) =>
            feeService.schedule(
                null,
                {
                    category: "transaction",
                    value: 500,
                    effectiveFrom: new Date(),
                    tax: "No tax",
                    region: "All countries",
                    keepExisting: true,
                },
                s,
            ),
        );

        const tooMuch = await requestRefund(client.bearer, milestone.id, 10_000_001);
        expect(tooMuch.status).toBe(409);

        const created = await requestRefund(client.bearer, milestone.id, 2_500_000);
        expect(created.status).toBe(200);
        expect(created.body.data).toMatchObject({
            kind: "customer_request",
            status: "requested",
            amountMinor: 2_500_000,
            simulated: false,
        });

        const duplicate = await requestRefund(client.bearer, milestone.id, 1_000_000);
        expect(duplicate.status).toBe(409);

        const held = await FundModel.findById(fundId);
        expect(held?.status).toBe("held");
        // Nothing has moved: the request alone never touches the ledger.
        expect(await ledgerService.balance("refund_in_transit")).toBe(0);
    });

    it("refuses a refund request from anyone but the client on the project", async () => {
        const { milestone } = await funded();
        const stranger = await person("client", "Stranger");
        const res = await requestRefund(stranger.bearer, milestone.id, 1_000);
        expect(res.status).toBe(404);
        expect(
            (await requestRefund(undefined as unknown as string, milestone.id, 1_000)).status,
        ).toBe(401);
    });

    it("needs the payouts permission to approve or reject; finance can only view", async () => {
        const { client, milestone } = await funded();
        const created = await requestRefund(client.bearer, milestone.id, 1_000_000);
        const refundId = created.body.data.id as string;
        const finance = await staffToken("finance");
        const admin = await staffToken("admin");

        expect((await staffPost(finance, `/funds/refunds/${refundId}/approve`)).status).toBe(403);
        const list = await request(app)
            .get(`${staff_prefix}/funds/refunds`)
            .set(staffHeaders(finance));
        expect(list.status).toBe(200);
        expect(list.body.data.refunds.length).toBeGreaterThan(0);
        // Finance may not execute either: that is a money-moving action.
        expect((await staffPost(finance, `/funds/refunds/${refundId}/confirm`)).status).toBe(403);
        expect(
            (
                await staffPost(admin, `/funds/refunds/${refundId}/reject`, {
                    note: "Not eligible yet",
                })
            ).status,
        ).toBe(200);
    });

    it("approves a partial refund: settles the fund, puts the rest to the agency and records the refund", async () => {
        const { client, milestone, fundId } = await funded(10_000_000);
        await inTx((s) =>
            feeService.schedule(
                null,
                {
                    category: "transaction",
                    value: 500,
                    effectiveFrom: new Date(),
                    tax: "No tax",
                    region: "All countries",
                    keepExisting: true,
                },
                s,
            ),
        );
        const created = await requestRefund(client.bearer, milestone.id, 3_000_000);
        const refundId = created.body.data.id as string;
        const admin = await staffToken("admin");
        const approved = await staffPost(admin, `/funds/refunds/${refundId}/approve`);
        expect(approved.status).toBe(200);
        expect(approved.body.data).toMatchObject({ status: "processing", amountMinor: 3_000_000 });

        const fund = await FundModel.findById(fundId);
        expect(fund?.status).toBe("released");
        expect(fund?.release?.refundMinor).toBe(3_000_000);
        expect(fund?.release?.agencyMinor).toBe(7_000_000);
        expect(await ledgerService.balance("refund_in_transit")).toBe(3_000_000);
        expect((await ledgerService.integrity()).ok).toBe(true);
        // Exactly one refund record exists for this fund: the approval links the request, it does not clone it.
        expect(await RefundModel.countDocuments({ fundId: new Types.ObjectId(fundId) })).toBe(1);
    });

    it("approves a full refund, returns the whole amount and leaves the agency nothing", async () => {
        const { client, milestone, fundId } = await funded(4_000_000);
        const inTransitBefore = await ledgerService.balance("refund_in_transit");
        const created = await requestRefund(client.bearer, milestone.id, 4_000_000);
        const admin = await staffToken("admin");
        const approved = await staffPost(admin, `/funds/refunds/${created.body.data.id}/approve`);
        expect(approved.status).toBe(200);
        const fund = await FundModel.findById(fundId);
        expect(fund?.status).toBe("refunded");
        expect(fund?.release?.agencyMinor).toBe(0);
        expect(fund?.release?.feeMinor).toBe(0);
        expect(await ledgerService.balance("refund_in_transit")).toBe(inTransitBefore + 4_000_000);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("executes a refund as a labelled DEMO_SIMULATED operation, once, with an audit event", async () => {
        const { client, milestone } = await funded();
        const created = await requestRefund(client.bearer, milestone.id, 1_000_000);
        const refundId = created.body.data.id as string;
        const admin = await staffToken("admin");
        await staffPost(admin, `/funds/refunds/${refundId}/approve`);

        const inTransitBefore = await ledgerService.balance("refund_in_transit");
        const done = await staffPost(admin, `/funds/refunds/${refundId}/confirm`);
        expect(done.status).toBe(200);
        expect(done.body.data).toMatchObject({
            status: "done",
            simulated: true,
            simulation: "DEMO_SIMULATED",
        });
        expect(String(done.body.data.providerRef)).toContain("DEMO_SIMULATED-REFUND-");
        // The refunded amount leaves in-transit for the partner cash account.
        expect(await ledgerService.balance("refund_in_transit")).toBe(inTransitBefore - 1_000_000);
        expect((await ledgerService.integrity()).ok).toBe(true);

        const again = await staffPost(admin, `/funds/refunds/${refundId}/confirm`);
        expect(again.status).toBe(409);
        expect(
            await AuditEventModel.countDocuments({ event: "money.refund_simulated" }),
        ).toBeGreaterThan(0);
    });

    it("returns a failed refund to the client's held balance and lets them ask again", async () => {
        const { client, milestone } = await funded(2_000_000);
        const created = await requestRefund(client.bearer, milestone.id, 2_000_000);
        const refundId = created.body.data.id as string;
        const admin = await staffToken("admin");
        await staffPost(admin, `/funds/refunds/${refundId}/approve`);
        const heldBefore = await ledgerService.balance("client_held");
        const inTransitBefore = await ledgerService.balance("refund_in_transit");

        const failed = await staffPost(admin, `/funds/refunds/${refundId}/fail`, {
            note: "The partner could not complete the refund",
        });
        expect(failed.status).toBe(200);
        expect(failed.body.data).toMatchObject({ status: "failed", simulated: false });
        expect(await ledgerService.balance("refund_in_transit")).toBe(inTransitBefore - 2_000_000);
        expect(await ledgerService.balance("client_held")).toBe(heldBefore + 2_000_000);
        expect((await ledgerService.integrity()).ok).toBe(true);

        // The fund is settled, so a new request is refused as a settled payment.
        const again = await requestRefund(client.bearer, milestone.id, 1_000_000);
        expect(again.status).toBe(409);
    });

    it("shows the refund to the client and to the hired agency, but not to a stranger", async () => {
        const { client, agency, milestone, project } = await funded();
        await requestRefund(client.bearer, milestone.id, 1_000_000);

        const mine = await request(app)
            .get(`${user_prefix}/market/refunds`)
            .set(userHeaders(client.bearer));
        expect(mine.status).toBe(200);
        expect(mine.body.data.refunds[0]).toMatchObject({ status: "requested" });

        const forAgency = await request(app)
            .get(`${user_prefix}/market/projects/${project.id}/refunds`)
            .set(userHeaders(agency.bearer));
        expect(forAgency.status).toBe(200);
        expect(forAgency.body.data.refunds.length).toBe(1);

        const stranger = await person("client", "Nobody");
        const denied = await request(app)
            .get(`${user_prefix}/market/projects/${project.id}/refunds`)
            .set(userHeaders(stranger.bearer));
        expect(denied.status).toBe(404);
    });

    it("answers a malformed project id as a client error, never a server error", async () => {
        const { client } = await funded();
        const malformed = await request(app)
            .get(`${user_prefix}/market/projects/not-a-project-id/refunds`)
            .set(userHeaders(client.bearer));
        expect(malformed.status).toBe(400);
        // The service itself refuses a malformed id too, so a future route cannot leak a cast error.
        await expect(refundService.forProject(client.id, "not-a-project-id")).rejects.toMatchObject(
            { httpStatus: 400 },
        );
    });
});
