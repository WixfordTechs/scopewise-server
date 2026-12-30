import { decodeCursor, encodeCursor, seekCondition } from "@shared/http/pagination.js";
import { moneySettingsService } from "@modules/money/services/money-settings.service.js";
import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { ConflictError, InvalidIdError, NotFoundError } from "@shared/errors/app.error.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import {
    eligibilityService,
    type EligibilityService,
} from "@modules/verification/services/eligibility.service.js";
import { recordActivity } from "@modules/delivery/services/activity.js";
import { startNextMilestone } from "@modules/delivery/services/project-progress.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { FlagModel } from "@modules/marketplace/models/flag.model.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";
import { staffNotificationProducer } from "@modules/notifications/staff-notification.producer.js";
import { loadNames } from "@modules/delivery/services/names.js";
import {
    auto_release_days,
    payout_ledger_key,
    reminder_days,
    type ReleaseHow,
} from "@modules/money/money.constants.js";
import { FundModel, type FundDoc } from "@modules/money/models/fund.model.js";
import { MoneyLockModel } from "@modules/money/models/money-lock.model.js";
import { PayoutModel } from "@modules/money/models/payout.model.js";
import { RefundModel } from "@modules/money/models/refund.model.js";
import { reconciliationService } from "@modules/money/services/reconciliation.service.js";
import { feeService, type FeeService } from "@modules/money/services/fee.service.js";
import { invoiceService, type InvoiceService } from "@modules/money/services/invoice.service.js";
import {
    ledgerService,
    roundHalfUp,
    type LedgerService,
} from "@modules/money/services/ledger.service.js";

const oid = (value: string, what: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError(`${what} is not a valid id.`);
    return new Types.ObjectId(value);
};
const day_ms = 24 * 3_600_000;
const norm = (value: string): string => value.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Funds, releases, refunds, payouts and fee sweeps (P8 F-03…F-08). Every state change is one transaction that also
 * writes the ledger posting and the audit event; every guarded update names the status it expects, so a retry or a
 * race cannot settle a fund twice. Nothing here calls a payment partner (F-01).
 */
/** How many of each list a staff snapshot shows (newest first). */
const snapshot_cap = 200;
export type MoneyList = "funds" | "payouts" | "refunds";

export class MoneyService {
    constructor(
        private readonly ledger: LedgerService = ledgerService,
        private readonly fees: FeeService = feeService,
        private readonly invoices: InvoiceService = invoiceService,
        private readonly audit: AuditService = auditService,
        private readonly eligibility: EligibilityService = eligibilityService,
    ) {}

    // ---- money in (called by the future webhook handler, never by staff) -----------------------------------

    public async recordFunding(
        input: { milestoneId: string; partnerRef: string; via: string },
        session: ClientSession,
    ): Promise<string> {
        const existing = await FundModel.findOne({ partnerRef: input.partnerRef })
            .session(session)
            .exec();
        if (existing) return existing._id.toString();
        const milestone = await MilestoneModel.findById(oid(input.milestoneId, "Milestone"))
            .session(session)
            .exec();
        if (!milestone) throw new NotFoundError("That milestone does not exist.");
        if (milestone.state === "approved")
            throw new ConflictError("That milestone is already approved.");
        const project = await ProjectModel.findById(milestone.projectId).session(session).exec();
        if (!project?.agencyId) throw new ConflictError("That project has no hired agency.");
        let fund;
        try {
            [fund] = await FundModel.create(
                [
                    {
                        milestoneId: milestone._id,
                        projectId: project._id,
                        clientId: project.clientId,
                        agencyId: project.agencyId,
                        amountMinor: milestone.amountMinor,
                        via: input.via,
                        partnerRef: input.partnerRef,
                    },
                ],
                { session },
            );
        } catch (error) {
            if ((error as { code?: number }).code === 11000)
                throw new ConflictError("This milestone is already funded.");
            throw error;
        }
        if (!fund) throw new ConflictError("The fund could not be created.");
        await MilestoneModel.updateOne(
            { _id: milestone._id },
            { $set: { fundId: fund._id.toString(), via: input.via, fundedAt: fund.fundedAt } },
            { session },
        ).exec();
        await this.ledger.post(
            {
                txKey: `fund:${fund._id.toString()}:in`,
                refType: "fund",
                refId: fund._id,
                memo: `Milestone ${milestone.number} funded via ${input.via}`,
                lines: [
                    {
                        account: "partner_cash",
                        direction: "debit",
                        amountMinor: milestone.amountMinor,
                    },
                    {
                        account: "client_held",
                        direction: "credit",
                        amountMinor: milestone.amountMinor,
                        partyId: project.clientId,
                    },
                ],
            },
            session,
        );
        await this.invoices.issueMilestoneInvoice(
            {
                projectId: project._id,
                fundId: fund._id,
                clientId: project.clientId,
                milestoneNumber: milestone.number,
                title: project.title,
                amountMinor: milestone.amountMinor,
            },
            session,
        );
        await this.audit.record(
            {
                event: "money.fund_funded",
                targetType: "fund",
                targetId: fund._id,
                metadata: { amountMinor: milestone.amountMinor },
            },
            { session },
        );
        return fund._id.toString();
    }

    // ---- releases ------------------------------------------------------------------------------------------

    /** The client approves a submitted milestone: the whole amount goes to the agency less the fee. */
    public async releaseByClient(
        clientId: string,
        fundId: string,
        session: ClientSession,
    ): Promise<void> {
        const fund = await this.fund(fundId, session);
        if (fund.clientId.toString() !== clientId)
            throw new NotFoundError("That fund does not exist.");
        await this.requireReleasable(fund, session);
        await this.settle(fund, { how: "client", agencyPercent: 100 }, session);
    }

    /** F-05: the daily job. One transaction per fund so one failure cannot hold up the rest. */
    public async runAutoRelease(now: Date): Promise<{ released: number; reminded: number }> {
        const cutoff = new Date(now.getTime() - auto_release_days * day_ms);
        const submitted = await MilestoneModel.find({
            state: "submitted",
            disputed: false,
            fundId: { $ne: null },
            submittedAt: { $ne: null },
        })
            .lean()
            .exec();
        let released = 0;
        let reminded = 0;
        for (const milestone of submitted) {
            const age = Math.floor((now.getTime() - milestone.submittedAt!.getTime()) / day_ms);
            try {
                if (milestone.submittedAt! <= cutoff) {
                    const done = await withTransaction(async (session) => {
                        const fund = await FundModel.findOne({
                            milestoneId: milestone._id,
                            status: "held",
                        })
                            .session(session)
                            .exec();
                        if (!fund) return false;
                        await this.requireReleasable(fund, session);
                        await this.settle(fund, { how: "auto", agencyPercent: 100 }, session);
                        return true;
                    });
                    if (done) released += 1;
                } else {
                    const due = [...reminder_days].filter((d) => age >= d).pop();
                    if (due !== undefined) {
                        await withTransaction(async (session) => {
                            const fund = await FundModel.findOne({
                                milestoneId: milestone._id,
                                status: "held",
                            })
                                .session(session)
                                .exec();
                            if (!fund) return;
                            await queueNotice(
                                {
                                    userId: fund.clientId.toString(),
                                    kind: "money.review_reminder",
                                    title: "A milestone is waiting for your review",
                                    subtitle: `It is released automatically ${auto_release_days} days after it was submitted.`,
                                    key: `fund:${fund._id.toString()}:reminder:${due}`,
                                },
                                session,
                            );
                        });
                        reminded += 1;
                    }
                }
            } catch {
                // A fund that cannot be released (for example no fee is scheduled) stays held and is retried tomorrow.
            }
        }
        return { released, reminded };
    }

    /** X-FIN-03: the dispute command. Release, refund or split; a repeat finds the fund settled and does nothing. */
    public async applyDispute(
        payload: {
            disputeId: string;
            fundId: string | null;
            kind: "release" | "refund" | "split";
            agencyPercent: number;
        },
        session: ClientSession,
    ): Promise<void> {
        if (!payload.fundId) throw new ConflictError("The dispute has no fund to settle.");
        const fund = await FundModel.findById(oid(payload.fundId, "Fund")).session(session).exec();
        if (!fund) throw new NotFoundError("That fund does not exist.");
        if (fund.status !== "held") return;
        const percent =
            payload.kind === "release"
                ? 100
                : payload.kind === "refund"
                  ? 0
                  : payload.agencyPercent;
        await this.settle(
            fund,
            {
                how: payload.kind === "split" ? "split" : "dispute",
                agencyPercent: percent,
                disputeId: oid(payload.disputeId, "Dispute"),
            },
            session,
        );
    }

    private async requireReleasable(fund: FundDoc, session: ClientSession): Promise<void> {
        const milestone = await MilestoneModel.findById(fund.milestoneId).session(session).exec();
        if (milestone?.state !== "submitted")
            throw new ConflictError("Only a submitted milestone can be released.");
        if (milestone.disputed)
            throw new ConflictError("A disputed milestone is settled by the dispute decision.");
    }

    /**
     * Settles one held fund. Either `agencyPercent` (the usual case) or an exact `refundMinor` (a client refund
     * request, where the refunded amount is fixed and the agency keeps the rest) decides the split.
     *
     * `refundRequestId` links an approved client refund request to the settlement instead of creating a second
     * refund record, so one request can never produce two refunds.
     */
    private async settle(
        fund: FundDoc,
        plan: {
            how: ReleaseHow;
            agencyPercent?: number;
            refundMinor?: number;
            disputeId?: Types.ObjectId;
            refundRequestId?: Types.ObjectId;
            refundWhy?: string;
        },
        session: ClientSession,
    ): Promise<void> {
        const agencyMinor =
            plan.refundMinor !== undefined
                ? fund.amountMinor - plan.refundMinor
                : roundHalfUp(fund.amountMinor * (plan.agencyPercent ?? 100), 100);
        if (agencyMinor < 0 || agencyMinor > fund.amountMinor) {
            throw new ConflictError("That refund is more than the amount held for this milestone.");
        }
        const refundMinor = fund.amountMinor - agencyMinor;
        const at = new Date();
        let feeMinor = 0;
        let feeVersion: number | null = null;
        if (agencyMinor > 0) {
            const version = await this.fees.requireTransactionFee(at, session);
            feeVersion = version.version;
            feeMinor = roundHalfUp(agencyMinor * version.value, 10_000);
        }
        const toAgency = agencyMinor - feeMinor;
        const status = agencyMinor > 0 ? "released" : "refunded";
        const res = await FundModel.updateOne(
            { _id: fund._id, status: "held" },
            {
                $set: {
                    status,
                    release: {
                        how: plan.how,
                        agencyMinor,
                        feeMinor,
                        refundMinor,
                        feeVersion,
                        disputeId: plan.disputeId ?? null,
                        at,
                    },
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0) throw new ConflictError("That fund was just settled.");

        const lines = [
            {
                account: "client_held" as const,
                direction: "debit" as const,
                amountMinor: fund.amountMinor,
                partyId: fund.clientId,
            },
            ...(toAgency > 0
                ? [
                      {
                          account: "agency_owed" as const,
                          direction: "credit" as const,
                          amountMinor: toAgency,
                          partyId: fund.agencyId,
                      },
                  ]
                : []),
            ...(feeMinor > 0
                ? [
                      {
                          account: "fees_unswept" as const,
                          direction: "credit" as const,
                          amountMinor: feeMinor,
                          feeVersion,
                      },
                  ]
                : []),
            ...(refundMinor > 0
                ? [
                      {
                          account: "refund_in_transit" as const,
                          direction: "credit" as const,
                          amountMinor: refundMinor,
                          partyId: fund.clientId,
                      },
                  ]
                : []),
        ];
        await this.ledger.post(
            {
                txKey: `fund:${fund._id.toString()}:settle`,
                refType: "fund",
                refId: fund._id,
                memo: `Settled ${plan.how}: agency ${agencyMinor}, refund ${refundMinor}, fee ${feeMinor}`,
                lines,
            },
            session,
        );
        if (refundMinor > 0) {
            let refundId: Types.ObjectId | null;
            if (plan.refundRequestId) {
                // The client already asked for this refund: move that record into processing instead of
                // creating a second one, so the request keeps its own id, requester and audit trail.
                const linked = await RefundModel.findOneAndUpdate(
                    { _id: plan.refundRequestId, status: "approved" },
                    { $set: { status: "processing", amountMinor: refundMinor } },
                    { session, returnDocument: "after" },
                ).exec();
                if (!linked)
                    throw new ConflictError("That refund request changed. Reload and try again.");
                refundId = linked._id;
            } else {
                const [refund] = await RefundModel.create(
                    [
                        {
                            fundId: fund._id,
                            clientId: fund.clientId,
                            agencyId: fund.agencyId,
                            projectId: fund.projectId,
                            kind: "dispute",
                            amountMinor: refundMinor,
                            why:
                                plan.refundWhy ??
                                (plan.how === "split" ? "Dispute split" : "Dispute refund"),
                        },
                    ],
                    { session },
                );
                refundId = refund?._id ?? null;
            }
            if (refundId) {
                await this.invoices.issueCreditNoteForRefund(
                    {
                        fundId: fund._id,
                        refundId,
                        amountMinor: refundMinor,
                    },
                    session,
                );
            }
        }
        if (plan.how === "client" || plan.how === "auto") {
            await MilestoneModel.updateOne(
                { _id: fund.milestoneId, state: "submitted" },
                { $set: { state: "approved" } },
                { session },
            ).exec();
        }
        if (
            plan.how === "client" ||
            plan.how === "auto" ||
            (plan.how === "dispute" && refundMinor === 0)
        ) {
            // The milestone ended approved, so the project moves on (P10 J-06).
            await recordActivity(session, {
                projectId: fund.projectId,
                actor: plan.how === "client" ? "client" : "system",
                kind: "milestone_approved",
                text:
                    plan.how === "auto"
                        ? "A milestone was approved automatically after 14 days."
                        : "A milestone was approved.",
                refId: fund.milestoneId.toString(),
            });
            await startNextMilestone(fund.projectId, session);
        }
        await this.audit.record(
            {
                event: "money.fund_released",
                targetType: "fund",
                targetId: fund._id,
                metadata: { how: plan.how, agencyMinor, feeMinor, refundMinor, feeVersion },
            },
            { session },
        );
        if (toAgency > 0) {
            await queueNotice(
                {
                    userId: fund.agencyId.toString(),
                    kind: "money.released",
                    title: "A milestone payment was released to you",
                    subtitle: "It is in your balance.",
                    key: `fund:${fund._id.toString()}:released`,
                },
                session,
            );
        }
    }

    // ---- staff actions (permission `payouts`, admin) -------------------------------------------------------

    public async remindClient(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const fund = await this.fund(id, session);
        const milestone = await MilestoneModel.findById(fund.milestoneId).session(session).exec();
        if (fund.status !== "held" || milestone?.state !== "submitted") {
            throw new ConflictError("Only a submitted, held milestone can be reminded.");
        }
        const today = new Date().toISOString().slice(0, 10);
        await queueNotice(
            {
                userId: fund.clientId.toString(),
                kind: "money.review_reminder",
                title: "A milestone is waiting for your review",
                subtitle: "Please approve it or ask for changes.",
                key: `fund:${fund._id.toString()}:staff-reminder:${today}`,
            },
            session,
        );
        await this.audit.record(
            {
                event: "money.fund_reminded",
                actorId: staff.id,
                targetType: "fund",
                targetId: fund._id,
            },
            { session },
        );
        return this.snapshot(session);
    }

    public async runAutoReleaseNow(staff: AuthenticatedStaff, session: ClientSession) {
        // Runs in the caller's transaction so the command stays all-or-nothing and idempotent.
        const now = new Date();
        const cutoff = new Date(now.getTime() - auto_release_days * day_ms);
        const due = await MilestoneModel.find({
            state: "submitted",
            disputed: false,
            fundId: { $ne: null },
            submittedAt: { $lte: cutoff },
        })
            .session(session)
            .exec();
        let released = 0;
        for (const milestone of due) {
            const fund = await FundModel.findOne({ milestoneId: milestone._id, status: "held" })
                .session(session)
                .exec();
            if (!fund) continue;
            await this.settle(fund, { how: "auto", agencyPercent: 100 }, session);
            released += 1;
        }
        await this.audit.record(
            { event: "money.release_run", actorId: staff.id, metadata: { released } },
            { session },
        );
        return this.snapshot(session);
    }

    public async sweepFees(staff: AuthenticatedStaff, session: ClientSession) {
        await this.lock("sweep", session);
        const amount = await this.ledger.balance("fees_unswept", session);
        if (amount <= 0) throw new ConflictError("There are no fees to sweep.");
        const sweepId = new Types.ObjectId();
        await this.ledger.post(
            {
                txKey: `sweep:${sweepId.toString()}`,
                refType: "sweep",
                refId: sweepId,
                memo: "Fees recognised as transaction revenue",
                lines: [
                    { account: "fees_unswept", direction: "debit", amountMinor: amount },
                    {
                        account: "revenue_transaction",
                        direction: "credit",
                        amountMinor: amount,
                        stream: "transaction",
                    },
                ],
            },
            session,
        );
        await this.audit.record(
            {
                event: "money.fees_swept",
                actorId: staff.id,
                targetType: "fund",
                targetId: sweepId,
                metadata: { amountMinor: amount },
            },
            { session },
        );
        return this.snapshot(session);
    }

    /**
     * Settles a held fund to honour an approved client refund request (F-06). The refund request is linked in,
     * so the settlement moves that record to `processing` instead of creating a second refund.
     */
    public async settleForRefundRequest(
        fundId: string,
        plan: { refundRequestId: Types.ObjectId; refundMinor: number },
        session: ClientSession,
    ): Promise<void> {
        const fund = await this.fund(fundId, session);
        await this.settle(
            fund,
            {
                how: "refund",
                refundMinor: plan.refundMinor,
                refundRequestId: plan.refundRequestId,
            },
            session,
        );
    }

    // ---- payouts (F-07) ------------------------------------------------------------------------------------

    /** The agency's request (customer route later). Amount is capped by what the ledger says it is owed. */
    public async requestPayout(
        input: {
            agencyId: string;
            amountMinor: number;
            method: string;
            accountName: string;
            methodVerified: boolean;
        },
        session: ClientSession,
    ): Promise<string> {
        const agencyId = oid(input.agencyId, "Agency");
        await this.lock(`agency:${input.agencyId}`, session);
        const minimum = await moneySettingsService.minimumPayoutMinor(session);
        if (input.amountMinor < minimum) {
            throw new ConflictError(
                `The minimum withdrawal is ${(minimum / 100).toLocaleString("en-US")} BDT.`,
            );
        }
        const available = await this.available(agencyId, session);
        if (input.amountMinor > available)
            throw new ConflictError("That is more than the agency's available balance.");
        const [doc] = await PayoutModel.create([{ ...input, agencyId }], { session });
        await this.audit.record(
            {
                event: "money.payout_requested",
                actorId: input.agencyId,
                targetType: "payout",
                targetId: doc!._id,
                metadata: { amountMinor: input.amountMinor },
            },
            { session },
        );
        // R7-10: the payout permission holder gets the bell row for the approval queue.
        await staffNotificationProducer.payoutRequested({ payoutId: doc!._id.toString() }, session);
        return doc!._id.toString();
    }

    /** Send needs all four checks green. A blocked check cannot be overridden (N-FIN-01). */
    public async sendPayout(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const payout = await this.payout(id, session);
        await this.lock(`agency:${payout.agencyId.toString()}`, session);
        if (payout.status !== "review")
            throw new ConflictError("Only a payout in review can be sent.");
        const failed = (await this.checks(payout, session)).find((c) => c.tone === "block");
        if (failed) throw new ConflictError(`${failed.title}: ${failed.detail}`);
        const owed = await this.ledger.balance("agency_owed", session, {
            partyId: payout.agencyId,
        });
        if (payout.amountMinor > owed)
            throw new ConflictError("The agency no longer has that much owed.");
        const res = await PayoutModel.updateOne(
            { _id: payout._id, status: "review" },
            {
                $set: {
                    status: "sent",
                    sentAt: new Date(),
                    approvedBy: new Types.ObjectId(staff.id),
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That payout changed. Reload and try again.");
        await this.ledger.post(
            {
                txKey: payout_ledger_key(payout._id.toString(), "sent", payout.attempts ?? 0),
                refType: "payout",
                refId: payout._id,
                memo: "Payout approved",
                lines: [
                    {
                        account: "agency_owed",
                        direction: "debit",
                        amountMinor: payout.amountMinor,
                        partyId: payout.agencyId,
                    },
                    {
                        account: "payout_in_transit",
                        direction: "credit",
                        amountMinor: payout.amountMinor,
                        partyId: payout.agencyId,
                    },
                ],
            },
            session,
        );
        await this.audit.record(
            {
                event: "money.payout_sent",
                actorId: staff.id,
                targetType: "payout",
                targetId: payout._id,
                metadata: { amountMinor: payout.amountMinor },
            },
            { session },
        );
        await this.notify(
            payout.agencyId,
            "payout_sent",
            "Your withdrawal was approved",
            "It is on its way.",
            payout._id,
            session,
            // The notice is deduplicated by key: a retried round must not collide with the first one.
            payout.attempts ? String(payout.attempts) : "",
        );
        return this.snapshot(session);
    }

    public async rejectPayout(
        staff: AuthenticatedStaff,
        id: string,
        note: string,
        session: ClientSession,
    ) {
        const payout = await this.payout(id, session);
        const res = await PayoutModel.updateOne(
            { _id: payout._id, status: "review" },
            {
                $set: {
                    status: "rejected",
                    reason: note,
                    approvedBy: new Types.ObjectId(staff.id),
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("Only a payout in review can be rejected.");
        await this.audit.record(
            {
                event: "money.payout_rejected",
                actorId: staff.id,
                targetType: "payout",
                targetId: payout._id,
                metadata: { reason: note },
            },
            { session },
        );
        await this.notify(
            payout.agencyId,
            "payout_rejected",
            "Your withdrawal was not approved",
            "The balance is still yours.",
            payout._id,
            session,
        );
        return this.snapshot(session);
    }

    public async askAgency(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const payout = await this.payout(id, session);
        if (payout.status !== "review")
            throw new ConflictError("Only a payout in review can be queried.");
        await PayoutModel.updateOne(
            { _id: payout._id },
            { $set: { askedAt: new Date() } },
            { session },
        ).exec();
        await this.notify(
            payout.agencyId,
            "payout_asked",
            "We need more information about your withdrawal",
            "Please check your payout details.",
            payout._id,
            session,
            // Asking again is allowed, so every question needs its own dedupe key.
            String(Date.now()),
        );
        await this.audit.record(
            {
                event: "money.payout_asked",
                actorId: staff.id,
                targetType: "payout",
                targetId: payout._id,
            },
            { session },
        );
        return this.snapshot(session);
    }

    public async markPaid(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const payout = await this.payout(id, session);
        const res = await PayoutModel.updateOne(
            { _id: payout._id, status: "sent" },
            { $set: { status: "paid", paidAt: new Date() } },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("Only a sent payout can be marked paid.");
        await this.ledger.post(
            {
                txKey: payout_ledger_key(payout._id.toString(), "paid", payout.attempts ?? 0),
                refType: "payout",
                refId: payout._id,
                memo: "Payout paid by the partner",
                lines: [
                    {
                        account: "payout_in_transit",
                        direction: "debit",
                        amountMinor: payout.amountMinor,
                        partyId: payout.agencyId,
                    },
                    {
                        account: "partner_cash",
                        direction: "credit",
                        amountMinor: payout.amountMinor,
                    },
                ],
            },
            session,
        );
        await this.audit.record(
            {
                event: "money.payout_paid",
                actorId: staff.id,
                targetType: "payout",
                targetId: payout._id,
                metadata: { amountMinor: payout.amountMinor },
            },
            { session },
        );
        await this.notify(
            payout.agencyId,
            "payout_paid",
            "Your withdrawal was paid",
            "Check your account.",
            payout._id,
            session,
            payout.attempts ? String(payout.attempts) : "",
        );
        return this.snapshot(session);
    }

    /** The partner reports a failed transfer: reverse the send so the money is owed again. */
    public async failPayout(payoutId: string, session: ClientSession): Promise<void> {
        const payout = await this.payout(payoutId, session);
        const res = await PayoutModel.updateOne(
            { _id: payout._id, status: "sent" },
            { $set: { status: "failed" }, $inc: { attempts: 1 } },
            { session },
        ).exec();
        if (res.matchedCount === 0) throw new ConflictError("Only a sent payout can fail.");
        await this.ledger.post(
            {
                txKey: payout_ledger_key(payout._id.toString(), "failed", payout.attempts ?? 0),
                refType: "payout",
                refId: payout._id,
                memo: "Payout failed, returned to the agency's balance",
                reversal: true,
                lines: [
                    {
                        account: "payout_in_transit",
                        direction: "debit",
                        amountMinor: payout.amountMinor,
                        partyId: payout.agencyId,
                    },
                    {
                        account: "agency_owed",
                        direction: "credit",
                        amountMinor: payout.amountMinor,
                        partyId: payout.agencyId,
                    },
                ],
            },
            session,
        );
    }

    // ---- read ----------------------------------------------------------------------------------------------

    /**
     * The newest page of each list, or — when `older` names one list and a cursor — the page of that list after the
     * cursor (the other lists are the newest page again, so a client can keep one snapshot and swap one list in).
     */
    public async snapshot(session?: ClientSession, older?: { list: MoneyList; cursor: string }) {
        const sx = session ?? null;
        const after = (list: MoneyList, field: string): Record<string, unknown> => {
            if (older?.list !== list) return {};
            const c = decodeCursor(older.cursor, ["at", "id"] as const);
            return seekCondition({
                field,
                direction: "desc",
                value: new Date(String(c.at)),
                id: new Types.ObjectId(String(c.id)),
            });
        };
        // One more than the page, so "there are older records" is known rather than guessed.
        const [fundRows, payoutRows, refundRows] = await Promise.all([
            FundModel.find(after("funds", "fundedAt"))
                .sort({ fundedAt: -1, _id: -1 })
                .limit(snapshot_cap + 1)
                .session(sx)
                .lean()
                .exec(),
            PayoutModel.find(after("payouts", "requestedAt"))
                .sort({ requestedAt: -1, _id: -1 })
                .limit(snapshot_cap + 1)
                .session(sx)
                .lean()
                .exec(),
            RefundModel.find(after("refunds", "createdAt"))
                .sort({ createdAt: -1, _id: -1 })
                .limit(snapshot_cap + 1)
                .session(sx)
                .lean()
                .exec(),
        ]);
        const cut = <T extends { _id: Types.ObjectId }>(rows: T[], at: (row: T) => Date) => {
            const page = rows.slice(0, snapshot_cap);
            const last = page[page.length - 1];
            return {
                page,
                next:
                    rows.length > snapshot_cap && last
                        ? encodeCursor({ at: at(last).toISOString(), id: last._id.toString() })
                        : null,
            };
        };
        const fundsPage = cut(fundRows, (r) => r.fundedAt);
        const payoutsPage = cut(payoutRows, (r) => r.requestedAt);
        const refundsPage = cut(refundRows, (r) => r.createdAt);
        const next = {
            funds: fundsPage.next,
            payouts: payoutsPage.next,
            refunds: refundsPage.next,
        };
        const funds = fundsPage.page;
        const payouts = payoutsPage.page;
        const refunds = refundsPage.page;
        const milestones = await MilestoneModel.find({
            _id: { $in: funds.map((f) => f.milestoneId) },
        })
            .session(sx)
            .lean()
            .exec();
        const projects = await ProjectModel.find({ _id: { $in: funds.map((f) => f.projectId) } })
            .session(sx)
            .lean()
            .exec();
        const milestone = new Map(milestones.map((m) => [m._id.toString(), m]));
        const project = new Map(projects.map((p) => [p._id.toString(), p]));
        const fundById = new Map(funds.map((f) => [f._id.toString(), f]));
        const staff = await StaffModel.find({
            _id: { $in: payouts.map((p) => p.approvedBy).filter(Boolean) },
        })
            .select({ name: 1, email: 1 })
            .session(sx)
            .lean()
            .exec();
        const staffName = new Map(staff.map((s) => [s._id.toString(), s.name ?? s.email]));
        const agencyIds = [...funds.map((f) => f.agencyId), ...payouts.map((p) => p.agencyId)];
        const names = await loadNames(
            funds.map((f) => f.clientId),
            agencyIds,
            session,
        );
        const owedRows = await ledgerOwedByAgency(session);

        const payoutViews = [];
        for (const p of payouts) {
            const checks = await this.checks(p, session);
            payoutViews.push({
                id: p._id.toString(),
                agency: names.agency(p.agencyId),
                agencyId: p.agencyId.toString(),
                amountMinor: p.amountMinor,
                method: p.method,
                accountName: p.accountName,
                businessName: await this.businessName(p.agencyId, session),
                methodVerified: p.methodVerified,
                openFlag:
                    checks.find((c) => c.title === "No fraud flag" && c.tone === "block")?.detail ??
                    null,
                requestedAt: p.requestedAt.toISOString(),
                status: p.status,
                sentAt: p.sentAt?.toISOString() ?? null,
                paidAt: p.paidAt?.toISOString() ?? null,
                approvedBy: p.approvedBy
                    ? (staffName.get(p.approvedBy.toString()) ?? "Staff")
                    : null,
                reason: p.reason,
                askedAt: p.askedAt?.toISOString() ?? null,
                simulated: p.simulated ?? false,
                simulation: p.simulation ?? null,
                reconciliationRef: p.reconciliationRef ?? null,
                attempts: p.attempts ?? 0,
                lastFailureReason: p.lastFailureReason ?? null,
                checks,
            });
        }
        const balances = await this.ledger.balances(session);
        return {
            next,
            funds: funds.map((f) => {
                const m = milestone.get(f.milestoneId.toString());
                const p = project.get(f.projectId.toString());
                const status =
                    f.status !== "held"
                        ? f.status
                        : m?.disputed
                          ? "dispute"
                          : m?.state === "submitted"
                            ? "submitted"
                            : m?.state === "changes_requested"
                              ? "changes"
                              : "held";
                return {
                    id: f._id.toString(),
                    projectId: f.projectId.toString(),
                    project: p?.title ?? "Project",
                    client: names.user(f.clientId),
                    agency: names.agency(f.agencyId),
                    milestone: m?.number ?? 0,
                    scope: m?.scope ?? "",
                    amountMinor: f.amountMinor,
                    via: f.via,
                    fundedAt: f.fundedAt.toISOString(),
                    submittedAt: m?.submittedAt?.toISOString() ?? null,
                    autoReleaseAt:
                        f.status === "held" &&
                        m?.state === "submitted" &&
                        m.submittedAt &&
                        !m.disputed
                            ? new Date(
                                  m.submittedAt.getTime() + auto_release_days * day_ms,
                              ).toISOString()
                            : null,
                    releasedAt: f.release?.at.toISOString() ?? null,
                    releaseHow: f.release?.how ?? null,
                    splitPercent:
                        f.release?.how === "split"
                            ? Math.round((f.release.agencyMinor / f.amountMinor) * 100)
                            : null,
                    refundedMinor: f.release?.refundMinor ?? 0,
                    feeMinor: f.release?.feeMinor ?? 0,
                    status,
                };
            }),
            payouts: payoutViews,
            refunds: refunds.map((r) => {
                const f = fundById.get(r.fundId.toString());
                const m = f ? milestone.get(f.milestoneId.toString()) : undefined;
                return {
                    id: r._id.toString(),
                    fundId: r.fundId.toString(),
                    project: (f && project.get(f.projectId.toString())?.title) ?? "Project",
                    client: names.user(r.clientId),
                    milestone: m ? `M${m.number}` : "—",
                    amountMinor: r.amountMinor,
                    to: f?.via ?? "Original method",
                    why: r.why,
                    kind: r.kind ?? "dispute",
                    at: r.createdAt.toISOString(),
                    status: r.status,
                    simulated: r.simulation !== null,
                    simulation: r.simulation ?? null,
                    providerRef: r.providerRef ?? null,
                    requestedAt: r.requestedAt?.toISOString() ?? null,
                    approvedAt: r.approvedAt?.toISOString() ?? null,
                    rejectionReason: r.rejectionReason ?? null,
                };
            }),
            agencyBalances: owedRows.map((row) => ({
                agencyId: row.id,
                agency: names.agency(new Types.ObjectId(row.id)),
                owedMinor: row.n,
            })),
            feeUnsweptMinor: balances.fees_unswept,
            held: {
                clientMinor: balances.client_held,
                owedMinor: balances.agency_owed,
                payoutInTransitMinor: balances.payout_in_transit,
                refundInTransitMinor: balances.refund_in_transit,
            },
            minimumPayoutMinor: await moneySettingsService.minimumPayoutMinor(session),
            reconciliation: await reconciliationService.summary(session),
        };
    }

    // ---- helpers -------------------------------------------------------------------------------------------

    /** The four mandatory checks (N-FIN-01), computed here and nowhere else. */
    public async checks(
        payout: { agencyId: Types.ObjectId; accountName: string; methodVerified: boolean },
        session?: ClientSession,
    ) {
        const sx = session ?? null;
        const eligibility = await this.eligibility.forAgency(payout.agencyId.toString());
        const business = await this.businessName(payout.agencyId, session);
        const flag = await FlagModel.findOne({
            agencyId: payout.agencyId,
            status: "open",
            severity: "red",
        })
            .session(sx)
            .lean()
            .exec();
        return [
            {
                tone: eligibility.canBePaidOut ? ("ok" as const) : ("block" as const),
                title: "Agency verified",
                detail: eligibility.canBePaidOut
                    ? "Verified and not suspended."
                    : "The agency is not verified or is suspended.",
            },
            {
                tone: payout.methodVerified ? ("ok" as const) : ("block" as const),
                title: "Method verified",
                detail: payout.methodVerified
                    ? "The payout method is verified."
                    : "The payout method is not verified.",
            },
            {
                tone:
                    norm(payout.accountName) === norm(business)
                        ? ("ok" as const)
                        : ("block" as const),
                title: "Account name matches",
                detail:
                    norm(payout.accountName) === norm(business)
                        ? "The account name matches the agency."
                        : `The account name "${payout.accountName}" does not match "${business}".`,
            },
            {
                tone: flag ? ("block" as const) : ("ok" as const),
                title: "No fraud flag",
                detail: flag ? "There is an open red flag on this agency." : "No open red flag.",
            },
        ];
    }

    private async businessName(agencyId: Types.ObjectId, session?: ClientSession): Promise<string> {
        const profile = await AgencyProfileModel.findOne({ userId: agencyId })
            .select({ agencyName: 1 })
            .session(session ?? null)
            .lean()
            .exec();
        return profile?.agencyName ?? "";
    }

    /** What an agency could withdraw right now: what it is owed, less withdrawals still in review. */
    public async availableFor(agencyId: string, session?: ClientSession): Promise<number> {
        const id = oid(agencyId, "Agency");
        const owed = await this.ledger.balance("agency_owed", session, { partyId: id });
        const pending = await PayoutModel.aggregate<{ n: number }>([
            { $match: { agencyId: id, status: "review" } },
            { $group: { _id: null, n: { $sum: "$amountMinor" } } },
        ])
            .session(session ?? null)
            .exec();
        return owed - (pending[0]?.n ?? 0);
    }

    private async available(agencyId: Types.ObjectId, session: ClientSession): Promise<number> {
        const owed = await this.ledger.balance("agency_owed", session, { partyId: agencyId });
        const pending = await PayoutModel.aggregate<{ n: number }>([
            { $match: { agencyId, status: "review" } },
            { $group: { _id: null, n: { $sum: "$amountMinor" } } },
        ])
            .session(session)
            .exec();
        return owed - (pending[0]?.n ?? 0);
    }

    private async lock(key: string, session: ClientSession): Promise<void> {
        await MoneyLockModel.updateOne(
            { key },
            { $inc: { n: 1 } },
            { upsert: true, session },
        ).exec();
    }

    private async fund(id: string, session: ClientSession) {
        const doc = await FundModel.findById(oid(id, "Fund")).session(session).exec();
        if (!doc) throw new NotFoundError("That fund does not exist.");
        return doc;
    }

    private async payout(id: string, session: ClientSession) {
        const doc = await PayoutModel.findById(oid(id, "Payout")).session(session).exec();
        if (!doc) throw new NotFoundError("That payout does not exist.");
        return doc;
    }

    private async notify(
        userId: Types.ObjectId,
        what: string,
        title: string,
        subtitle: string,
        id: Types.ObjectId,
        session: ClientSession,
        /** Distinguishes a repeat of the same event (a retried payout round). Empty keeps the first-round key. */
        suffix = "",
    ) {
        await queueNotice(
            {
                userId: userId.toString(),
                kind: `money.${what}`,
                title,
                subtitle,
                key: `payout:${id.toString()}:${what}${suffix === "" ? "" : `:${suffix}`}`,
            },
            session,
        );
    }
}

async function ledgerOwedByAgency(session?: ClientSession): Promise<{ id: string; n: number }[]> {
    const { LedgerEntryModel } = await import("@modules/money/models/ledger-entry.model.js");
    const rows = await LedgerEntryModel.aggregate<{ _id: Types.ObjectId; n: number }>([
        { $match: { account: "agency_owed", partyId: { $ne: null } } },
        {
            $group: {
                _id: "$partyId",
                n: {
                    $sum: {
                        $cond: [
                            { $eq: ["$direction", "credit"] },
                            "$amountMinor",
                            { $multiply: ["$amountMinor", -1] },
                        ],
                    },
                },
            },
        },
        { $match: { n: { $ne: 0 } } },
    ])
        .session(session ?? null)
        .exec();
    return rows.map((r) => ({ id: r._id.toString(), n: r.n }));
}

export const moneyService = new MoneyService();
