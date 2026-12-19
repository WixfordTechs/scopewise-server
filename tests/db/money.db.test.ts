import type { Express } from "express";
import { Types } from "mongoose";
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
import { UserNotificationModel } from "@modules/notifications/models/user-notification.model.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { PayoutModel } from "@modules/money/models/payout.model.js";
import { RefundModel } from "@modules/money/models/refund.model.js";
import { FeeVersionModel } from "@modules/money/models/fee-version.model.js";
import { InvoiceModel } from "@modules/money/models/invoice.model.js";
import { InvoiceSequenceModel } from "@modules/money/models/invoice-sequence.model.js";
import { MoneyLockModel } from "@modules/money/models/money-lock.model.js";
import {
    ReconciliationRunModel,
    StatementModel,
} from "@modules/money/models/reconciliation.model.js";
import {
    ledgerService,
    roundHalfUp,
    type LedgerService,
} from "@modules/money/services/ledger.service.js";
import { MoneyService, moneyService } from "@modules/money/services/money.service.js";
import { feeService } from "@modules/money/services/fee.service.js";
import { reconciliationService } from "@modules/money/services/reconciliation.service.js";
import { invoiceService } from "@modules/money/services/invoice.service.js";
import { runMoneyDaily, dailyKey } from "@modules/money/services/money.job.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { verification_checks } from "@modules/profile/models/client-profile.model.js";
import { ChangeRequestModel } from "@modules/delivery/models/change-request.model.js";
import { DisputeModel } from "@modules/delivery/models/dispute.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { ReviewModel } from "@modules/delivery/models/review.model.js";
import { changeRequestService } from "@modules/delivery/services/change-request.service.js";
import { disputeService } from "@modules/delivery/services/dispute.service.js";
import { reviewModerationService } from "@modules/delivery/services/review-moderation.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { FlagModel } from "@modules/marketplace/models/flag.model.js";
import { NdaAcceptanceModel } from "@modules/marketplace/models/nda-acceptance.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";
import { driveOutbox } from "./outbox-drive.js";

/**
 * P6 marketplace moderation and sponsorship against a real replica set: the state machines (reversible hold and
 * hide, final remove), permissions, audit, idempotent replay, the flag suspension in one transaction, the
 * sponsorship eligibility gate, and the in-app notice that never carries the staff reason.
 */
const bff_secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Staff@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("money");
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
        UserNotificationModel.init(),
        ProjectModel.init(),
        BidModel.init(),
        FlagModel.init(),
        NdaAcceptanceModel.init(),
        ChangeRequestModel.init(),
        FundModel.init(),
        LedgerEntryModel.init(),
        PayoutModel.init(),
        RefundModel.init(),
        FeeVersionModel.init(),
        InvoiceModel.init(),
        InvoiceSequenceModel.init(),
        MoneyLockModel.init(),
        ReconciliationRunModel.init(),
        StatementModel.init(),
        VerificationApplicationModel.init(),
        DisputeModel.init(),
        MilestoneModel.init(),
        ReviewModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": bff_secret,
    "x-staff-client-ip": `10.9.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`,
});
const key = (): string => `6f1b3c4d-2222-4333-8444-${String(++seq).padStart(12, "0")}`;

const staffToken = async (role: StaffRole): Promise<string> => {
    const email = `mkt${++seq}@example.test`;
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
const as = (token: string, withKey = false) => ({
    ...bff(),
    authorization: `Bearer ${token}`,
    ...(withKey ? { "idempotency-key": key() } : {}),
});

const customer = async (role: "client" | "agency", name: string) => {
    const user = await UserModel.create({
        email: `mk${++seq}@example.com`,
        name,
        status: "active",
        passwordHash: await hashPassword(password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    if (role === "agency") {
        await AgencyProfileModel.create({
            userId: user._id,
            slug: `agency-${seq}`,
            agencyName: name,
            tier: "listed",
        });
    }
    return user;
};

const inTx = <T>(work: (s: import("mongoose").ClientSession) => Promise<T>) =>
    withTransaction(work);
const post = (token: string, path: string, body: object = {}) =>
    request(app).post(`${prefix}${path}`).set(as(token, true)).send(body);

let refSeq = 0;
const fee = (bps = 100) =>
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

const funded = async (amountMinor = 30_000_000, submittedDaysAgo: number | null = 0) => {
    const client = await customer("client", "Client Co");
    const agency = await customer("agency", "Money Studio");
    const project = await ProjectModel.create({
        clientId: client._id,
        agencyId: agency._id,
        title: "Portal",
        budgetMinor: amountMinor * 3,
        status: "published",
    });
    const milestone = await MilestoneModel.create({
        projectId: project._id,
        number: 1,
        scope: "MVP",
        amountMinor,
        state: submittedDaysAgo === null ? "in_progress" : "submitted",
        submittedAt:
            submittedDaysAgo === null ? null : new Date(Date.now() - submittedDaysAgo * 86_400_000),
    });
    const fundId = await inTx((s) =>
        moneyService.recordFunding(
            { milestoneId: milestone.id, partnerRef: `PR-${++refSeq}`, via: "bKash" },
            s,
        ),
    );
    return { client, agency, project, milestone, fundId };
};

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

describe("ledger (P8 F-02)", () => {
    it("refuses an unbalanced or empty posting, posts once per key, and cannot be edited", async () => {
        const ref = new Types.ObjectId();
        await expect(
            inTx((s) =>
                ledgerService.post(
                    {
                        txKey: "t:bad",
                        refType: "t",
                        refId: ref,
                        memo: "x",
                        lines: [
                            { account: "partner_cash", direction: "debit", amountMinor: 5 },
                            {
                                account: "client_held",
                                direction: "credit",
                                amountMinor: 4,
                                partyId: ref,
                            },
                        ],
                    },
                    s,
                ),
            ),
        ).rejects.toThrow(/Unbalanced/);
        await expect(
            inTx((s) =>
                ledgerService.post(
                    {
                        txKey: "t:neg",
                        refType: "t",
                        refId: ref,
                        memo: "x",
                        lines: [
                            { account: "partner_cash", direction: "debit", amountMinor: 0 },
                            { account: "client_held", direction: "credit", amountMinor: 0 },
                        ],
                    },
                    s,
                ),
            ),
        ).rejects.toThrow(/positive/);
        const posting = {
            txKey: "t:ok",
            refType: "t",
            refId: ref,
            memo: "x",
            lines: [
                { account: "partner_cash" as const, direction: "debit" as const, amountMinor: 7 },
                {
                    account: "client_held" as const,
                    direction: "credit" as const,
                    amountMinor: 7,
                    partyId: ref,
                },
            ],
        };
        expect(await inTx((s) => ledgerService.post(posting, s))).toBe(true);
        expect(await inTx((s) => ledgerService.post(posting, s))).toBe(false);
        expect(await LedgerEntryModel.countDocuments({ txKey: "t:ok" })).toBe(2);
        await expect(
            LedgerEntryModel.updateOne({ txKey: "t:ok" }, { amountMinor: 1 }),
        ).rejects.toThrow(/append-only/);
        await expect(LedgerEntryModel.deleteMany({ txKey: "t:ok" })).rejects.toThrow(/append-only/);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("rounds half up on a table of cases", () => {
        expect(roundHalfUp(1_000_050, 10_000)).toBe(100); // 100.005 -> 100
        expect(roundHalfUp(1_000_150, 10_000)).toBe(100); // 100.015 -> 100
        expect(roundHalfUp(150, 100)).toBe(2);
        expect(roundHalfUp(149, 100)).toBe(1);
        expect(roundHalfUp(250, 100)).toBe(3);
        expect(roundHalfUp(0, 100)).toBe(0);
        expect(dailyKey(new Date("2026-12-16T23:59:00Z"))).toBeNull(); // 05:59 in Dhaka
        expect(dailyKey(new Date("2026-12-17T00:00:00Z"))).toBe("2026-12-17"); // 06:00 in Dhaka
        expect(dailyKey(new Date("2026-12-16T10:00:00Z"))).toBe("2026-12-16");
    });
});

describe("funds and releases (P8 F-03…F-05)", () => {
    it("records funding once per partner reference and keeps the ledger balanced", async () => {
        const { milestone, fundId } = await funded(10_000_000, null);
        const partnerRef = (await FundModel.findById(fundId))!.partnerRef;
        const again = await inTx((s) =>
            moneyService.recordFunding({ milestoneId: milestone.id, partnerRef, via: "bKash" }, s),
        );
        expect(again).toBe(fundId);
        expect(await FundModel.countDocuments({ milestoneId: milestone._id })).toBe(1);
        expect((await MilestoneModel.findById(milestone._id))?.fundId).toBe(fundId);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("refuses a release when no fee is scheduled, then prices it on the version in force", async () => {
        await FeeVersionModel.deleteMany({});
        const { client, fundId } = await funded();
        await expect(
            inTx((s) => moneyService.releaseByClient(client.id, fundId, s)),
        ).rejects.toThrow(/No transaction fee/);
        expect((await FundModel.findById(fundId))?.status).toBe("held");

        await fee(100);
        const before = await ledgerService.balance("agency_owed");
        await inTx((s) => moneyService.releaseByClient(client.id, fundId, s));
        const doc = await FundModel.findById(fundId);
        expect(doc).toMatchObject({ status: "released" });
        expect(doc?.release).toMatchObject({
            how: "client",
            agencyMinor: 30_000_000,
            feeMinor: 300_000,
            refundMinor: 0,
            feeVersion: 1,
        });
        expect((await ledgerService.balance("agency_owed")) - before).toBe(29_700_000);
        expect(await ledgerService.balance("fees_unswept")).toBeGreaterThanOrEqual(300_000);
        expect((await MilestoneModel.findById(doc?.milestoneId))?.state).toBe("approved");
        await expect(
            inTx((s) => moneyService.releaseByClient(client.id, fundId, s)),
        ).rejects.toThrow();
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("never releases a disputed milestone by the client path and only the owning client can release", async () => {
        await fee();
        const { client, agency, milestone, fundId } = await funded();
        await expect(
            inTx((s) => moneyService.releaseByClient(agency.id, fundId, s)),
        ).rejects.toThrow(/does not exist/);
        await MilestoneModel.updateOne({ _id: milestone._id }, { disputed: true });
        await expect(
            inTx((s) => moneyService.releaseByClient(client.id, fundId, s)),
        ).rejects.toThrow(/dispute/);
    });

    it("auto-releases after 14 days, reminds on day 7 and 13, skips disputes, and runs once a day after 06:00 Dhaka", async () => {
        await fee();
        const old = await funded(10_000_000, 15);
        const day7 = await funded(10_000_000, 8);
        const day13 = await funded(10_000_000, 13);
        const disputed = await funded(10_000_000, 20);
        await MilestoneModel.updateOne({ _id: disputed.milestone._id }, { disputed: true });

        // The job runs only after 06:00 in Dhaka (UTC+6). Pick a moment that is always past it, whatever the clock
        // says now, so the test does not depend on the time of day it runs.
        const early = new Date("2026-12-16T22:30:00Z"); // 04:30 in Dhaka
        expect(await runMoneyDaily(early)).toBeNull();
        const dhakaHour = (new Date().getUTCHours() + 6) % 24;
        const runAt = new Date(Date.now() + (dhakaHour < 6 ? (6.5 - dhakaHour) * 3_600_000 : 0));
        expect(await runMoneyDaily(runAt)).not.toBeNull();
        expect(await runMoneyDaily(runAt)).toBeNull();
        expect((await FundModel.findById(old.fundId))?.status).toBe("released");
        expect((await FundModel.findById(old.fundId))?.release?.how).toBe("auto");
        expect((await FundModel.findById(disputed.fundId))?.status).toBe("held");
        await driveOutbox();
        const kinds = async (id: Types.ObjectId) =>
            (await UserNotificationModel.find({ userId: id, kind: "money.review_reminder" }))
                .length;
        expect(await kinds(day7.client._id)).toBe(1);
        expect(await kinds(day13.client._id)).toBe(1);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("cannot settle one fund twice when a client release races a dispute refund", async () => {
        await fee();
        const { client, fundId } = await funded(10_000_000);
        const results = await Promise.allSettled([
            inTx((s) => moneyService.releaseByClient(client.id, fundId, s)),
            inTx((s) =>
                moneyService.applyDispute(
                    {
                        disputeId: new Types.ObjectId().toString(),
                        fundId,
                        kind: "refund",
                        agencyPercent: 0,
                    },
                    s,
                ),
            ),
        ]);
        expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
        expect(
            await LedgerEntryModel.countDocuments({ txKey: `fund:${fundId}:settle` }),
        ).toBeLessThanOrEqual(4);
        expect(await FundModel.countDocuments({ _id: fundId, status: { $ne: "held" } })).toBe(1);
        const settlements = await LedgerEntryModel.distinct("txKey", {
            txKey: `fund:${fundId}:settle`,
        });
        expect(settlements).toHaveLength(1);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("lets only `payouts` run a release now and finance only view", async () => {
        await fee();
        const admin = await staffToken("admin");
        const finance = await staffToken("finance");
        const { fundId } = await funded(10_000_000, 16);
        expect((await request(app).get(`${prefix}/funds`).set(as(finance))).status).toBe(200);
        expect((await post(finance, "/funds/release-run")).status).toBe(403);
        expect((await post(admin, "/funds/release-run")).status).toBe(200);
        expect((await FundModel.findById(fundId))?.status).toBe("released");
        expect((await request(app).get(`${prefix}/fees`).set(as(finance))).status).toBe(403);
    });
});

describe("dispute decision becomes money movement only through the command (P8 F-05/F-06)", () => {
    it("settles a split once, creates a refund without a fee on it, and confirms it", async () => {
        await fee(100);
        const admin = await staffToken("admin");
        const { client, milestone, fundId } = await funded(10_000_000);
        const disputeId = await inTx((s) =>
            disputeService.open(
                {
                    milestoneId: milestone.id,
                    by: "client",
                    byId: client.id,
                    title: "Split me",
                    statement: "Half is fine",
                },
                s,
            ),
        );
        const ledgerBefore = await LedgerEntryModel.countDocuments();
        const transitBefore = await ledgerService.balance("refund_in_transit");
        expect(
            (
                await post(admin, `/disputes/${disputeId}/decide`, {
                    kind: "split",
                    agencyPercent: 60,
                    reason: "Sixty percent of the work was delivered",
                })
            ).status,
        ).toBe(200);
        // The decision alone moved no money.
        expect(await LedgerEntryModel.countDocuments()).toBe(ledgerBefore);
        expect((await FundModel.findById(fundId))?.status).toBe("held");

        await driveOutbox();
        await driveOutbox();
        const fund = await FundModel.findById(fundId);
        expect(fund?.status).toBe("released");
        expect(fund?.release).toMatchObject({
            how: "split",
            agencyMinor: 6_000_000,
            feeMinor: 60_000,
            refundMinor: 4_000_000,
        });
        const refund = await RefundModel.findOne({ fundId });
        expect(refund).toMatchObject({ amountMinor: 4_000_000, status: "processing" });
        expect((await ledgerService.balance("refund_in_transit")) - transitBefore).toBe(4_000_000);
        expect(await LedgerEntryModel.countDocuments({ txKey: `fund:${fundId}:settle` })).toBe(4);

        expect((await post(admin, `/funds/refunds/${refund?.id}/confirm`)).status).toBe(200);
        expect((await post(admin, `/funds/refunds/${refund?.id}/confirm`)).status).toBe(409);
        expect(await ledgerService.balance("refund_in_transit")).toBe(transitBefore);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("refunds in full with no fee at all", async () => {
        await FeeVersionModel.deleteMany({});
        const admin = await staffToken("admin");
        const { client, milestone, fundId } = await funded(5_000_000);
        const disputeId = await inTx((s) =>
            disputeService.open(
                {
                    milestoneId: milestone.id,
                    by: "client",
                    byId: client.id,
                    title: "Refund",
                    statement: "Nothing delivered",
                },
                s,
            ),
        );
        await post(admin, `/disputes/${disputeId}/decide`, {
            kind: "refund",
            reason: "Nothing was delivered at all here",
        });
        await driveOutbox();
        const fund = await FundModel.findById(fundId);
        expect(fund?.status).toBe("refunded");
        expect(fund?.release).toMatchObject({
            feeMinor: 0,
            agencyMinor: 0,
            refundMinor: 5_000_000,
            feeVersion: null,
        });
    });
});

describe("payouts (P8 F-07)", () => {
    const owedAgency = async () => {
        await fee();
        const ctx = await funded(30_000_000);
        await inTx((s) => moneyService.releaseByClient(ctx.client.id, ctx.fundId, s));
        return ctx;
    };

    it("blocks a payout whose checks fail and cannot be overridden, then sends once when all four pass", async () => {
        const admin = await staffToken("admin");
        const { agency } = await owedAgency();
        const id = await inTx((s) =>
            moneyService.requestPayout(
                {
                    agencyId: agency.id,
                    amountMinor: 1_000_000,
                    method: "bKash",
                    accountName: "Someone Else",
                    methodVerified: false,
                },
                s,
            ),
        );
        const blocked = await post(admin, `/funds/payouts/${id}/send`);
        expect(blocked.status).toBe(409);
        expect(await ledgerService.balance("payout_in_transit")).toBe(0);

        await verified(agency._id);
        await PayoutModel.updateOne(
            { _id: id },
            { methodVerified: true, accountName: "money  studio" },
        );
        const [a, b] = await Promise.all([
            post(admin, `/funds/payouts/${id}/send`),
            post(admin, `/funds/payouts/${id}/send`),
        ]);
        expect([a.status, b.status].sort()).toEqual([200, 409]);
        expect(await ledgerService.balance("payout_in_transit")).toBe(1_000_000);
        expect(await LedgerEntryModel.countDocuments({ txKey: `payout:${id}:sent` })).toBe(2);

        expect((await post(admin, `/funds/payouts/${id}/paid`)).status).toBe(200);
        expect((await post(admin, `/funds/payouts/${id}/paid`)).status).toBe(409);
        expect(await ledgerService.balance("payout_in_transit")).toBe(0);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("enforces the minimum and the available balance, and an open red flag blocks the send", async () => {
        const admin = await staffToken("admin");
        const { agency } = await owedAgency();
        const owed = await ledgerService.balance("agency_owed", undefined, { partyId: agency._id });
        await expect(
            inTx((s) =>
                moneyService.requestPayout(
                    {
                        agencyId: agency.id,
                        amountMinor: 100,
                        method: "bank",
                        accountName: "x",
                        methodVerified: true,
                    },
                    s,
                ),
            ),
        ).rejects.toThrow(/minimum/);
        await expect(
            inTx((s) =>
                moneyService.requestPayout(
                    {
                        agencyId: agency.id,
                        amountMinor: owed + 1,
                        method: "bank",
                        accountName: "x",
                        methodVerified: true,
                    },
                    s,
                ),
            ),
        ).rejects.toThrow(/more than/);
        const id = await inTx((s) =>
            moneyService.requestPayout(
                {
                    agencyId: agency.id,
                    amountMinor: 500_000,
                    method: "bank",
                    accountName: "Money Studio",
                    methodVerified: true,
                },
                s,
            ),
        );
        await verified(agency._id);
        await FlagModel.create({
            kind: "contact",
            severity: "red",
            agencyId: agency._id,
            location: "Bid",
            text: "x",
        });
        const res = await post(admin, `/funds/payouts/${id}/send`);
        expect(res.status).toBe(409);
        expect(JSON.stringify(res.body)).toContain("fraud");
        expect((await post(admin, `/funds/payouts/${id}/reject`, { note: "no" })).status).toBe(400);
        expect(
            (
                await post(admin, `/funds/payouts/${id}/reject`, {
                    note: "Open red flag, review first",
                })
            ).status,
        ).toBe(200);
        expect(await ledgerService.balance("agency_owed", undefined, { partyId: agency._id })).toBe(
            owed,
        );
    });

    it("returns a failed payout to the agency's balance by a reversing posting", async () => {
        const admin = await staffToken("admin");
        const { agency } = await owedAgency();
        const id = await inTx((s) =>
            moneyService.requestPayout(
                {
                    agencyId: agency.id,
                    amountMinor: 700_000,
                    method: "bank",
                    accountName: "Money Studio",
                    methodVerified: true,
                },
                s,
            ),
        );
        await verified(agency._id);
        const owed = await ledgerService.balance("agency_owed", undefined, { partyId: agency._id });
        expect((await post(admin, `/funds/payouts/${id}/send`)).status).toBe(200);
        await inTx((s) => moneyService.failPayout(id, s));
        expect(await ledgerService.balance("agency_owed", undefined, { partyId: agency._id })).toBe(
            owed,
        );
        expect((await PayoutModel.findById(id))?.status).toBe("failed");
        expect(
            await LedgerEntryModel.countDocuments({ txKey: `payout:${id}:failed`, reversal: true }),
        ).toBe(2);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });
});

describe("fees sweep, revenue and reconciliation (P8 F-08…F-11)", () => {
    it("sweeps the unswept fees into revenue once and the revenue view equals the ledger", async () => {
        await fee(200);
        const admin = await staffToken("admin");
        const { client, fundId } = await funded(10_000_000);
        await inTx((s) => moneyService.releaseByClient(client.id, fundId, s));
        const unswept = await ledgerService.balance("fees_unswept");
        expect(unswept).toBeGreaterThan(0);
        expect((await post(admin, "/funds/sweep")).status).toBe(200);
        expect((await post(admin, "/funds/sweep")).status).toBe(409);
        expect(await ledgerService.balance("fees_unswept")).toBe(0);
        const revenue = await request(app).get(`${prefix}/revenue`).set(as(admin));
        const tx = revenue.body.data.streams.find((s: { key: string }) => s.key === "transaction");
        expect(tx.values.reduce((a: number, b: number) => a + b, 0)).toBe(
            await ledgerService.balance("revenue_transaction"),
        );
        expect(revenue.body.data.ledger[0].amountMinor).toBeGreaterThan(0);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("says no statement is not ok, alerts on a mismatch, resolves by hand, and runs once a day", async () => {
        await fee();
        const admin = await staffToken("admin");
        const finance = await staffToken("finance");
        await ReconciliationRunModel.deleteMany({});
        await StatementModel.deleteMany({});
        const today = new Date();
        expect(await reconciliationService.runDaily(today)).toBe("no_statement");
        expect(await reconciliationService.runDaily(today)).toBe("no_statement");
        expect(await ReconciliationRunModel.countDocuments()).toBe(1);

        const cash = await ledgerService.balance("partner_cash");
        await ReconciliationRunModel.deleteMany({});
        const stmt = await post(finance, "/funds/reconciliation/statement", {
            balanceMinor: cash + 500,
            asOf: new Date().toISOString(),
            note: "Bank statement",
        });
        expect(stmt.status).toBe(200);
        expect(await reconciliationService.runDaily(today)).toBe("discrepancy");
        const open = (await request(app).get(`${prefix}/funds`).set(as(finance))).body.data
            .reconciliation.openDiscrepancy;
        expect(open).toMatchObject({ differenceMinor: 500 });
        expect(
            await AuditEventModel.countDocuments({ event: "money.discrepancy_found" }),
        ).toBeGreaterThanOrEqual(1);
        const fin = await StaffModel.findOne({ role: "finance" });
        const { StaffNotificationModel } =
            await import("@modules/notifications/models/staff-notification.model.js");
        expect(
            await StaffNotificationModel.countDocuments({
                recipientId: fin?._id,
                title: /Reconciliation/,
            }),
        ).toBeGreaterThanOrEqual(1);

        expect(
            (await post(finance, `/funds/reconciliation/${open.id}/resolve`, { note: "x" })).status,
        ).toBe(400);
        expect(
            (
                await post(finance, `/funds/reconciliation/${open.id}/resolve`, {
                    note: "Bank fee of 500 booked by hand",
                })
            ).status,
        ).toBe(200);
        expect(
            (
                await post(finance, `/funds/reconciliation/${open.id}/resolve`, {
                    note: "Bank fee of 500 booked by hand",
                })
            ).status,
        ).toBe(409);
        void admin;
    });
});

describe("financial invariants and provider-independent resilience (R6-03, R6-13)", () => {
    it("refuses every ledger mutation path and records a reversal as a new posting", async () => {
        const ref = new Types.ObjectId();
        const party = new Types.ObjectId();
        const before = await ledgerService.balances();
        const posting = {
            txKey: "inv:reversal:in",
            refType: "inv",
            refId: ref,
            memo: "invariant posting",
            lines: [
                { account: "partner_cash" as const, direction: "debit" as const, amountMinor: 500 },
                {
                    account: "client_held" as const,
                    direction: "credit" as const,
                    amountMinor: 500,
                    partyId: party,
                },
            ],
        };
        expect(await inTx((s) => ledgerService.post(posting, s))).toBe(true);
        expect(
            await inTx((s) =>
                ledgerService.post(
                    {
                        txKey: "inv:reversal:out",
                        refType: "inv",
                        refId: ref,
                        memo: "reversing posting",
                        reversal: true,
                        lines: [
                            {
                                account: "client_held",
                                direction: "debit",
                                amountMinor: 500,
                                partyId: party,
                            },
                            { account: "partner_cash", direction: "credit", amountMinor: 500 },
                        ],
                    },
                    s,
                ),
            ),
        ).toBe(true);
        expect(await ledgerService.balances()).toEqual(before);
        const reversed = await LedgerEntryModel.find({ txKey: "inv:reversal:out" }).lean();
        expect(reversed).toHaveLength(2);
        expect(reversed.every((row) => row.reversal)).toBe(true);

        const filter = { txKey: "inv:reversal:in" };
        await expect(
            LedgerEntryModel.updateMany(filter, { $set: { amountMinor: 1 } }),
        ).rejects.toThrow(/append-only/);
        await expect(
            LedgerEntryModel.findOneAndUpdate(filter, { $set: { amountMinor: 1 } }),
        ).rejects.toThrow(/append-only/);
        await expect(
            LedgerEntryModel.replaceOne(filter, { ...posting, memo: "changed" }),
        ).rejects.toThrow(/append-only/);
        await expect(LedgerEntryModel.deleteOne(filter)).rejects.toThrow(/append-only/);
        await expect(LedgerEntryModel.findOneAndDelete(filter)).rejects.toThrow(/append-only/);
        await expect(
            LedgerEntryModel.bulkWrite([
                { updateOne: { filter, update: { $set: { memo: "x" } } } },
            ]),
        ).rejects.toThrow(/append-only/);
        await expect(LedgerEntryModel.bulkWrite([{ deleteOne: { filter } }])).rejects.toThrow(
            /append-only/,
        );
        const row = await LedgerEntryModel.findOne(filter).exec();
        row!.amountMinor = 1;
        await expect(row!.save()).rejects.toThrow(/append-only/);

        // Posting validation: a party account must name its party, and the key/memo are bounded.
        await expect(
            inTx((s) =>
                ledgerService.post(
                    {
                        txKey: "inv:no-party",
                        refType: "inv",
                        refId: ref,
                        memo: "x",
                        lines: [
                            { account: "partner_cash", direction: "debit", amountMinor: 1 },
                            { account: "client_held", direction: "credit", amountMinor: 1 },
                        ],
                    },
                    s,
                ),
            ),
        ).rejects.toThrow(/must name its party/);
        await expect(
            inTx((s) =>
                ledgerService.post(
                    {
                        txKey: " ",
                        refType: "inv",
                        refId: ref,
                        memo: "x",
                        lines: [
                            { account: "partner_cash", direction: "debit", amountMinor: 1 },
                            { account: "partner_cash", direction: "credit", amountMinor: 1 },
                        ],
                    },
                    s,
                ),
            ),
        ).rejects.toThrow(/txKey/);
        await expect(
            inTx((s) =>
                ledgerService.post(
                    {
                        txKey: "inv:long-memo",
                        refType: "inv",
                        refId: ref,
                        memo: "x".repeat(201),
                        lines: [
                            { account: "partner_cash", direction: "debit", amountMinor: 1 },
                            { account: "partner_cash", direction: "credit", amountMinor: 1 },
                        ],
                    },
                    s,
                ),
            ),
        ).rejects.toThrow(/memo/);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("integrity catches an unbalanced posting even when global debits and credits cancel", async () => {
        const ref = new Types.ObjectId();
        const base = {
            refType: "inv",
            refId: ref,
            currency: "BDT" as const,
            partyId: null,
            stream: null,
            feeVersion: null,
            memo: "tampered",
            reversal: false,
            postedAt: new Date(),
        };
        // A: +1 debit overall; B: -1 debit overall. Debits = credits globally, and partner_cash still equals
        // liabilities + revenue, so only a per-posting check can see the corruption.
        await LedgerEntryModel.insertMany([
            {
                ...base,
                txKey: "inv:unbal:a",
                line: 0,
                account: "partner_cash",
                direction: "debit",
                amountMinor: 10,
            },
            {
                ...base,
                txKey: "inv:unbal:a",
                line: 1,
                account: "revenue_transaction",
                direction: "credit",
                amountMinor: 9,
            },
            {
                ...base,
                txKey: "inv:unbal:b",
                line: 0,
                account: "revenue_transaction",
                direction: "debit",
                amountMinor: 1,
            },
            {
                ...base,
                txKey: "inv:unbal:b",
                line: 1,
                account: "partner_cash",
                direction: "credit",
                amountMinor: 2,
            },
        ]);
        expect((await ledgerService.integrity()).ok).toBe(false);
        // Remove the simulated corruption through the raw collection (the model rightly refuses).
        await LedgerEntryModel.collection.deleteMany({
            txKey: { $in: ["inv:unbal:a", "inv:unbal:b"] },
        });
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("rolls back the fund, milestone and audit when the ledger write fails inside the transaction", async () => {
        await fee();
        const { client, milestone, fundId } = await funded(5_000_000, 0);
        const broken = new MoneyService({
            post: () => Promise.reject(new Error("ledger unavailable")),
        } as unknown as LedgerService);
        await expect(inTx((s) => broken.releaseByClient(client.id, fundId, s))).rejects.toThrow(
            /ledger unavailable/,
        );

        expect((await FundModel.findById(fundId))?.status).toBe("held");
        expect((await FundModel.findById(fundId))?.release).toBeNull();
        expect((await MilestoneModel.findById(milestone._id))?.state).toBe("submitted");
        expect(await LedgerEntryModel.countDocuments({ txKey: `fund:${fundId}:settle` })).toBe(0);
        expect(
            await AuditEventModel.countDocuments({
                event: "money.fund_released",
                targetId: new Types.ObjectId(fundId),
            }),
        ).toBe(0);
        // The rolled-back fund is still releasable by the normal path.
        await inTx((s) => moneyService.releaseByClient(client.id, fundId, s));
        expect((await FundModel.findById(fundId))?.status).toBe("released");
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("treats a retried funding webhook as the same fund and never writes a second incoming posting", async () => {
        await fee();
        const { client, milestone, fundId } = await funded(3_000_000, 0);
        const partnerRef = (await FundModel.findById(fundId))!.partnerRef;
        await inTx((s) => moneyService.releaseByClient(client.id, fundId, s));

        // A replayed provider webhook after settlement returns the same fund and changes nothing.
        const replayed = await inTx((s) =>
            moneyService.recordFunding({ milestoneId: milestone.id, partnerRef, via: "bKash" }, s),
        );
        expect(replayed).toBe(fundId);
        expect(await FundModel.countDocuments({ milestoneId: milestone._id })).toBe(1);
        expect(await LedgerEntryModel.countDocuments({ txKey: `fund:${fundId}:in` })).toBe(2);
        expect((await FundModel.findById(fundId))?.status).toBe("released");

        // A second partner reference for the same milestone is refused by the unique milestone rule.
        await expect(
            inTx((s) =>
                moneyService.recordFunding(
                    {
                        milestoneId: milestone.id,
                        partnerRef: `${partnerRef}-other`,
                        via: "bKash",
                    },
                    s,
                ),
            ),
        ).rejects.toMatchObject({ httpStatus: 409 });
        expect(await FundModel.countDocuments({ milestoneId: milestone._id })).toBe(1);
        expect((await ledgerService.integrity()).ok).toBe(true);
    });

    it("rounds a split half-up with no money lost, and settles concurrent fee sweeps and mark-paid once", async () => {
        await fee(100);
        const split = await funded(10_000_001, 0);
        await inTx((s) =>
            moneyService.applyDispute(
                {
                    disputeId: new Types.ObjectId().toString(),
                    fundId: split.fundId,
                    kind: "split",
                    agencyPercent: 50,
                },
                s,
            ),
        );
        const release = (await FundModel.findById(split.fundId))!.release!;
        expect(release).toMatchObject({
            how: "split",
            agencyMinor: 5_000_001,
            feeMinor: 50_000,
            refundMinor: 5_000_000,
        });
        const settlement = await LedgerEntryModel.find({
            txKey: `fund:${split.fundId}:settle`,
        }).lean();
        const debit = settlement
            .filter((row) => row.direction === "debit")
            .reduce((sum, row) => sum + row.amountMinor, 0);
        const credit = settlement
            .filter((row) => row.direction === "credit")
            .reduce((sum, row) => sum + row.amountMinor, 0);
        expect(debit).toBe(credit);
        expect(credit).toBe(10_000_001);
        expect(await RefundModel.countDocuments({ fundId: split.fundId })).toBe(1);
        expect((await ledgerService.integrity()).ok).toBe(true);

        // Two concurrent fee sweeps: one wins, the second sees no unswept fees.
        const admin = await staffToken("admin");
        const sweeps = await Promise.all([
            post(admin, "/funds/sweep"),
            post(admin, "/funds/sweep"),
        ]);
        expect(sweeps.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(await ledgerService.balance("fees_unswept")).toBe(0);

        // Two concurrent mark-paid calls on a sent payout: one succeeds and one paid posting exists.
        const ctx = await funded(20_000_000, 0);
        await inTx((s) => moneyService.releaseByClient(ctx.client.id, ctx.fundId, s));
        await verified(ctx.agency._id);
        const payoutId = await inTx((s) =>
            moneyService.requestPayout(
                {
                    agencyId: ctx.agency.id,
                    amountMinor: 1_000_000,
                    method: "bKash",
                    accountName: "Money Studio",
                    methodVerified: true,
                },
                s,
            ),
        );
        expect((await post(admin, `/funds/payouts/${payoutId}/send`)).status).toBe(200);
        const paid = await Promise.all([
            post(admin, `/funds/payouts/${payoutId}/paid`),
            post(admin, `/funds/payouts/${payoutId}/paid`),
        ]);
        expect(paid.map((r) => r.status).sort()).toEqual([200, 409]);
        expect(await LedgerEntryModel.countDocuments({ txKey: `payout:${payoutId}:paid` })).toBe(2);
        expect((await PayoutModel.findById(payoutId))?.status).toBe("paid");
        expect((await ledgerService.integrity()).ok).toBe(true);
    });
});

describe("invoices and credit notes (M14-T13, N-FIN-05, N-FIN-07)", () => {
    it("issues a gap-free VAT-inclusive invoice in the funding transaction, with the DEMO issuer snapshot", async () => {
        const { client, project, fundId } = await funded(1_150_000);
        const invoice = await InvoiceModel.findOne({ fundId }).lean().exec();
        expect(invoice).toMatchObject({
            number: expect.stringMatching(/^INV-[A-F0-9]{6}-01$/),
            kind: "invoice",
            projectId: project._id,
            billedTo: client._id,
            billedToName: "Client Co",
            purpose: "M1 · Portal",
            amountMinor: 1_150_000,
            netMinor: 1_000_000,
            vatMinor: 150_000,
            vatRateBps: 1500,
            vatLabel: "15% VAT (DEMO)",
            issuer: "ScopeWise (DEMO)",
            issuerBin: "DEMO-BIN-0000000000",
            retentionYears: 6,
            status: "paid",
        });
        const audit = await AuditEventModel.findOne({
            event: "money.invoice_issued",
            targetId: invoice?._id,
        })
            .lean()
            .exec();
        expect(audit?.metadata).toMatchObject({
            number: invoice?.number,
            fundId,
            amountMinor: 1_150_000,
        });

        // A second milestone on the same project takes the next number.
        const second = await MilestoneModel.create({
            projectId: project._id,
            number: 2,
            scope: "Phase two",
            amountMinor: 500_000,
            state: "in_progress",
        });
        await inTx((s) =>
            moneyService.recordFunding(
                { milestoneId: second.id, partnerRef: `PR-${++refSeq}`, via: "bKash" },
                s,
            ),
        );
        const next = await InvoiceModel.findOne({ milestoneNumber: 2 }).lean().exec();
        expect(next?.number).toBe(`${invoice?.number.slice(0, -2)}02`);

        // A rolled-back transaction does not burn a number (gap-free).
        const freshProject = new Types.ObjectId();
        await expect(
            inTx(async (s) => {
                await invoiceService.issueMilestoneInvoice(
                    {
                        projectId: freshProject,
                        fundId: new Types.ObjectId(),
                        clientId: client._id,
                        milestoneNumber: 1,
                        title: "Aborted",
                        amountMinor: 100_000,
                    },
                    s,
                );
                throw new Error("abort");
            }),
        ).rejects.toThrow("abort");
        const retried = await inTx((s) =>
            invoiceService.issueMilestoneInvoice(
                {
                    projectId: freshProject,
                    fundId: new Types.ObjectId(),
                    clientId: client._id,
                    milestoneNumber: 1,
                    title: "Retried",
                    amountMinor: 100_000,
                },
                s,
            ),
        );
        expect(retried.number).toMatch(/-01$/);
    });

    it("issues a credit note with its own sequence when a refund settles, and shows invoices to project parties only", async () => {
        await FeeVersionModel.deleteMany({});
        const { client, agency, project, fundId } = await funded(10_000_000);
        await fee(500);
        const original = await InvoiceModel.findOne({ fundId }).lean().exec();
        expect(original?.number).toMatch(/-01$/);

        await inTx((s) =>
            moneyService.applyDispute(
                {
                    disputeId: new Types.ObjectId().toString(),
                    fundId,
                    kind: "split",
                    agencyPercent: 60,
                },
                s,
            ),
        );
        const credit = await InvoiceModel.findOne({ fundId, kind: "credit_note" }).lean().exec();
        expect(credit).toMatchObject({
            number: expect.stringMatching(/^CN-[A-F0-9]{6}-01$/),
            kind: "credit_note",
            invoiceId: original?._id,
            amountMinor: 4_000_000,
            netMinor: 3_478_261,
            vatMinor: 521_739,
            vatRateBps: 1500,
            issuer: original?.issuer,
            issuerBin: original?.issuerBin,
            status: "credited",
        });
        expect(await invoiceService.listForProject(client.id, project.id)).toHaveLength(2);
        expect(await invoiceService.listForProject(agency.id, project.id)).toHaveLength(2);
        const outsider = await customer("client", "Outsider");
        await expect(invoiceService.listForProject(outsider.id, project.id)).rejects.toThrow(
            /does not exist/,
        );
    });
});
