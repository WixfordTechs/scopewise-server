import type { Express } from "express";
import { type Types, type ClientSession } from "mongoose";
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
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { FeeVersionModel } from "@modules/money/models/fee-version.model.js";
import { InvoiceModel } from "@modules/money/models/invoice.model.js";
import { InvoiceSequenceModel } from "@modules/money/models/invoice-sequence.model.js";
import { MoneyLockModel } from "@modules/money/models/money-lock.model.js";
import { PayoutModel } from "@modules/money/models/payout.model.js";
import { RefundModel } from "@modules/money/models/refund.model.js";
import { SettlementModel } from "@modules/money/models/settlement.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { verification_checks } from "@modules/profile/models/client-profile.model.js";
import { feeService } from "@modules/money/services/fee.service.js";
import { ledgerService } from "@modules/money/services/ledger.service.js";
import { moneyService } from "@modules/money/services/money.service.js";
import { hashPassword } from "@shared/security/password.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { connectIsolatedDb } from "./helpers.js";

const prefix = "/api/v1/staff";
const bff_secret = process.env.STAFF_BFF_SECRET ?? "";
const password = "issued.token";

let app: Express;
let cleanup: () => Promise<void>;
let seq = 0;
let refSeq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("settlement");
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
        PayoutModel.init(),
        RefundModel.init(),
        SettlementModel.init(),
        VerificationApplicationModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": bff_secret,
    "x-staff-client-ip": "10.11.11.11",
});
const key = (): string => `9c3d5e6f-5555-4666-8777-${String(++seq).padStart(12, "0")}`;
const as = (bearer: string, withKey = false) => ({
    ...bff(),
    authorization: `Bearer ${bearer}`,
    ...(withKey ? { "idempotency-key": key() } : {}),
});

const staffToken = async (role: StaffRole): Promise<string> => {
    const email = `st${++seq}@example.test`;
    await staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const post = (bearer: string, path: string, body: object = {}) =>
    request(app).post(`${prefix}${path}`).set(as(bearer, true)).send(body);
const get = (bearer: string, path: string) => request(app).get(`${prefix}${path}`).set(as(bearer));

const inTx = <T>(work: (s: ClientSession) => Promise<T>) => withTransaction(work);

const fee = (bps = 500) =>
    inTx((s) =>
        feeService.schedule(
            null,
            {
                category: "transaction",
                value: bps,
                effectiveFrom: new Date(),
                tax: "No tax",
                region: "All countries",
                keepExisting: true,
            },
            s,
        ),
    );

const verified = (agencyUserId: Types.ObjectId) =>
    VerificationApplicationModel.create({
        agencyUserId,
        status: "verified",
        tier: "verified",
        checks: Object.fromEntries(verification_checks.map((check) => [check, 1])),
        checkMeta: {},
        documents: [],
        references: [],
        affiliated: false,
        version: 1,
        submittedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
        suspended: false,
    });

/** An agency with one released milestone, so it is owed money in the current period. */
const owedAgency = async (amountMinor = 12_000_000, name = "Ledger Studio") => {
    const client = await UserModel.create({
        email: `sc${++seq}@example.com`,
        name: "Settlement Client",
        status: "active",
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: client._id, role: "client" });
    const agency = await UserModel.create({
        email: `sa${++seq}@example.com`,
        name,
        status: "active",
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: agency._id, role: "agency" });
    await AgencyProfileModel.create({
        userId: agency._id,
        slug: `sa-${seq}`,
        agencyName: name,
        tier: "listed",
    });
    await verified(agency._id);
    const project = await ProjectModel.create({
        clientId: client._id,
        agencyId: agency._id,
        title: "Settlement project",
        budgetMinor: amountMinor * 2,
        status: "published",
    });
    const milestone = await MilestoneModel.create({
        projectId: project._id,
        number: 1,
        scope: "MVP",
        amountMinor,
        state: "submitted",
        submittedAt: new Date(),
    });
    const fundId = await inTx((s) =>
        moneyService.recordFunding(
            { milestoneId: milestone.id, partnerRef: `SET-${++refSeq}`, via: "bKash" },
            s,
        ),
    );
    await inTx((s) => moneyService.releaseByClient(client._id.toString(), fundId, s));
    return { client, agency, project, milestone, fundId, name };
};

describe("settlement records (F-08)", () => {
    it("calculates an agency's payable from the ledger and the release snapshots, and is idempotent", async () => {
        await fee(500);
        const { agency } = await owedAgency(10_000_000);
        const admin = await staffToken("admin");
        const start = new Date(Date.now() - 86_400_000);
        const end = new Date(Date.now() + 86_400_000);

        const first = await post(admin, "/settlements", {
            agencyId: agency._id.toString(),
            periodStart: start.toISOString(),
            periodEnd: end.toISOString(),
        });
        expect(first.status).toBe(200);
        expect(first.body.data).toMatchObject({
            releasedGrossMinor: 10_000_000,
            feeMinor: 500_000,
            netReleasedMinor: 9_500_000,
            status: "draft",
            simulated: true,
            simulation: "DEMO_SIMULATED",
            ledgerIntegrityOk: true,
        });
        expect(first.body.data.providerRef).toContain("DEMO_SIMULATED-SETTLE-");
        expect(first.body.data.closingBalanceMinor).toBe(
            await ledgerService.balance("agency_owed", undefined, { partyId: agency._id }),
        );

        // The same agency and period returns the stored record instead of a second one.
        const second = await post(admin, "/settlements", {
            agencyId: agency._id.toString(),
            periodStart: start.toISOString(),
            periodEnd: end.toISOString(),
        });
        expect(second.status).toBe(200);
        expect(second.body.data.id).toBe(first.body.data.id);
        expect(await SettlementModel.countDocuments({ agencyId: agency._id })).toBe(1);
    });

    it("refuses a backwards period and shows the list to finance", async () => {
        const { agency } = await owedAgency(2_000_000);
        const admin = await staffToken("admin");
        const finance = await staffToken("finance");
        const bad = await post(admin, "/settlements", {
            agencyId: agency._id.toString(),
            periodStart: new Date().toISOString(),
            periodEnd: new Date(Date.now() - 86_400_000).toISOString(),
        });
        expect(bad.status).toBe(400);
        const list = await get(finance, "/settlements");
        expect(list.status).toBe(200);
        expect(Array.isArray(list.body.data.settlements)).toBe(true);
    });

    it("confirms a draft once, voids a draft once, and only the payouts holder may do either", async () => {
        const { agency } = await owedAgency(3_000_000);
        const admin = await staffToken("admin");
        const finance = await staffToken("finance");
        const created = await post(admin, "/settlements", {
            agencyId: agency._id.toString(),
            periodStart: new Date(Date.now() - 86_400_000).toISOString(),
            periodEnd: new Date(Date.now() + 86_400_000).toISOString(),
        });
        const id = created.body.data.id as string;
        expect((await post(finance, `/settlements/${id}/confirm`)).status).toBe(403);
        expect((await post(admin, `/settlements/${id}/confirm`)).status).toBe(200);
        expect((await post(admin, `/settlements/${id}/confirm`)).status).toBe(409);
        // A confirmed settlement can no longer be voided; voiding is only for a draft.
        expect(
            (await post(admin, `/settlements/${id}/void`, { note: "Wrong period" })).status,
        ).toBe(409);
        const second = await post(admin, "/settlements", {
            agencyId: agency._id.toString(),
            periodStart: new Date(Date.now() - 172_800_000).toISOString(),
            periodEnd: new Date(Date.now() - 86_400_000).toISOString(),
        });
        expect(second.status).toBe(200);
        const voided = await post(admin, `/settlements/${second.body.data.id}/void`, {
            note: "Chosen by mistake",
        });
        expect(voided.status).toBe(200);
        expect(voided.body.data).toMatchObject({ status: "void" });
        expect(
            (await post(admin, `/settlements/${second.body.data.id}/void`, { note: "Again" }))
                .status,
        ).toBe(409);
    });
});

describe("payout execution and retry (F-07)", () => {
    it("executes a sent payout as a labelled simulation with a reconciliation reference, and never twice", async () => {
        await fee(500);
        const admin = await staffToken("admin");
        const { agency, name } = await owedAgency(8_000_000);
        const owed = await ledgerService.balance("agency_owed", undefined, {
            partyId: agency._id,
        });
        const id = await inTx((s) =>
            moneyService.requestPayout(
                {
                    agencyId: agency._id.toString(),
                    amountMinor: 2_000_000,
                    method: "bKash",
                    accountName: name,
                    methodVerified: true,
                },
                s,
            ),
        );
        expect((await post(admin, `/funds/payouts/${id}/send`)).status).toBe(200);

        const paid = await post(admin, `/funds/payouts/${id}/paid`);
        expect(paid.status).toBe(200);
        const row = await PayoutModel.findById(id);
        expect(row?.status).toBe("paid");
        expect(row?.simulated).toBe(true);
        expect(row?.simulation).toBe("DEMO_SIMULATED");
        expect(String(row?.reconciliationRef)).toContain("DEMO_SIMULATED-PAYOUT-");
        expect(row?.attempts).toBe(1);
        // A paid payout never says it moved real money, and the ledger balance reflects the payout only.
        expect(
            await ledgerService.balance("payout_in_transit", undefined, { partyId: agency._id }),
        ).toBe(0);
        expect(await ledgerService.balance("agency_owed", undefined, { partyId: agency._id })).toBe(
            owed - 2_000_000,
        );
        expect((await ledgerService.integrity()).ok).toBe(true);

        expect((await post(admin, `/funds/payouts/${id}/paid`)).status).toBe(409);
        expect(
            await AuditEventModel.countDocuments({ event: "money.payout_simulated" }),
        ).toBeGreaterThan(0);
    });

    it("fails a sent payout, returns the money, and retries it back into review without a false payment", async () => {
        await fee(500);
        const admin = await staffToken("admin");
        const { agency, name } = await owedAgency(6_000_000);
        const owed = await ledgerService.balance("agency_owed", undefined, {
            partyId: agency._id,
        });
        const id = await inTx((s) =>
            moneyService.requestPayout(
                {
                    agencyId: agency._id.toString(),
                    amountMinor: 1_500_000,
                    method: "bKash",
                    accountName: name,
                    methodVerified: true,
                },
                s,
            ),
        );
        expect((await post(admin, `/funds/payouts/${id}/send`)).status).toBe(200);
        expect(
            (
                await post(admin, `/funds/payouts/${id}/fail`, {
                    note: "The bank rejected the transfer",
                })
            ).status,
        ).toBe(200);
        const failed = await PayoutModel.findById(id);
        expect(failed?.status).toBe("failed");
        expect(failed?.paidAt).toBeNull();
        expect(failed?.attempts).toBe(1);
        expect(await ledgerService.balance("agency_owed", undefined, { partyId: agency._id })).toBe(
            owed,
        );

        const retried = await post(admin, `/funds/payouts/${id}/retry`);
        expect(retried.status).toBe(200);
        const back = await PayoutModel.findById(id);
        expect(back?.status).toBe("review");
        expect(back?.attempts).toBe(1);
        expect((await post(admin, `/funds/payouts/${id}/retry`)).status).toBe(409);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("debits the agency again when a failed payout is retried and re-sent, so it cannot pay twice", async () => {
        await fee(500);
        const admin = await staffToken("admin");
        const { agency, name } = await owedAgency(6_000_000);
        const owed = await ledgerService.balance("agency_owed", undefined, {
            partyId: agency._id,
        });
        const id = await inTx((s) =>
            moneyService.requestPayout(
                {
                    agencyId: agency._id.toString(),
                    amountMinor: 1_500_000,
                    method: "bKash",
                    accountName: name,
                    methodVerified: true,
                },
                s,
            ),
        );
        expect((await post(admin, `/funds/payouts/${id}/send`)).status).toBe(200);
        expect(await ledgerService.balance("agency_owed", undefined, { partyId: agency._id })).toBe(
            owed - 1_500_000,
        );
        expect(
            (
                await post(admin, `/funds/payouts/${id}/fail`, {
                    note: "The bank rejected the transfer",
                })
            ).status,
        ).toBe(200);
        expect(await ledgerService.balance("agency_owed", undefined, { partyId: agency._id })).toBe(
            owed,
        );
        expect((await post(admin, `/funds/payouts/${id}/retry`)).status).toBe(200);
        // The second round must post its own debit: the first round's key already exists.
        expect((await post(admin, `/funds/payouts/${id}/send`)).status).toBe(200);
        expect(await ledgerService.balance("agency_owed", undefined, { partyId: agency._id })).toBe(
            owed - 1_500_000,
        );
        expect(await ledgerService.balance("payout_in_transit")).toBe(1_500_000);
        expect(await LedgerEntryModel.countDocuments({ txKey: `payout:${id}:sent:1` })).toBe(2);

        expect((await post(admin, `/funds/payouts/${id}/paid`)).status).toBe(200);
        expect(await ledgerService.balance("payout_in_transit")).toBe(0);
        expect(await ledgerService.balance("agency_owed", undefined, { partyId: agency._id })).toBe(
            owed - 1_500_000,
        );
        expect(await LedgerEntryModel.countDocuments({ txKey: `payout:${id}:paid:1` })).toBe(2);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("refuses to mark an unpaid payout paid and never reports a bank transfer", async () => {
        const admin = await staffToken("admin");
        const { agency, name } = await owedAgency(4_000_000);
        const id = await inTx((s) =>
            moneyService.requestPayout(
                {
                    agencyId: agency._id.toString(),
                    amountMinor: 1_000_000,
                    method: "bKash",
                    accountName: name,
                    methodVerified: true,
                },
                s,
            ),
        );
        // Still in review: execution must be refused.
        expect((await post(admin, `/funds/payouts/${id}/paid`)).status).toBe(409);
        const snapshot = await get(admin, "/funds");
        const row = (snapshot.body.data.payouts as Array<{ id: string }>).find(
            (payout) => payout.id === id,
        );
        expect(row).toBeDefined();
        expect(JSON.stringify(row)).not.toContain("bank_transfer");
    });
});
