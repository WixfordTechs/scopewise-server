import { Types, type ClientSession } from "mongoose";
import { type AuditService, auditService } from "@shared/audit/audit.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { ConflictError, NotFoundError, PreconditionFailedError } from "@shared/errors/app.error.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";
import { subscriptionGate } from "@modules/marketplace/subscription-gate.js";
import { demo_simulated_label } from "@modules/money/money.constants.js";
import { PaymentIntentModel } from "@modules/money/models/payment-intent.model.js";
import { SubscriptionModel } from "@modules/money/models/subscription.model.js";
import { feeService, type FeeService } from "@modules/money/services/fee.service.js";
import { paymentService, type PaymentService } from "@modules/money/services/payment.service.js";
import type { PaymentView } from "@modules/money/payment.schemas.js";

/** The current billing period: one UTC calendar month. */
export const currentPeriod = (now: Date = new Date()) => {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    return { start, end };
};

/**
 * Subscription billing lifecycle (R6-09).
 *
 * **Provider capability boundary.** The ShurjoPay Sandbox has no recurring charge, no mandate and no
 * card-on-file: nothing here can bill an agency on a schedule. What exists is the honest lifecycle — one
 * subscription row per agency per period, a payment intent the agency starts itself, verification, and a
 * period payment state — plus a manual collection step an operator could repeat each month. A live recurring
 * charge is not implemented and cannot be until a provider that supports it is chosen.
 *
 * A **sandbox** payment never grants a paid entitlement: the subscription stays `pending_payment` and the
 * period is marked `sandbox_paid`, so no screen can read it as a real subscription.
 */
export class SubscriptionBillingService {
    constructor(
        private readonly payments: PaymentService = paymentService,
        private readonly fees: FeeService = feeService,
        private readonly audit: AuditService = auditService,
    ) {}

    /** The plan price for this period, refusing when no subscription fee is scheduled (F-09). */
    public async amountForPeriod(at: Date): Promise<number> {
        const version = await this.fees.activeFor("subscription", at);
        if (!version) {
            throw new PreconditionFailedError(
                "No subscription price is scheduled, so a payment cannot be priced.",
            );
        }
        return version.value;
    }

    /** The price this period would be charged at today, or null when no subscription fee is scheduled yet. */
    private async quotedPrice(at: Date): Promise<number | null> {
        const version = await this.fees.activeFor("subscription", at);
        return version && version.value >= 1 ? version.value : null;
    }

    /** The honest state a screen may show, plus the period and its payment state. */
    public async status(agencyId: string) {
        const gate = await subscriptionGate.status(agencyId);
        const { start, end } = currentPeriod();
        const id = Types.ObjectId.isValid(agencyId) ? new Types.ObjectId(agencyId) : null;
        const row = id
            ? await SubscriptionModel.findOne({ agencyId: id, periodStart: start }).lean().exec()
            : null;
        const intents = id
            ? await PaymentIntentModel.find({
                  kind: "subscription_sandbox",
                  agencyId: id,
                  subscriptionPeriodStart: start,
              })
                  .sort({ createdAt: -1, _id: -1 })
                  .limit(10)
                  .lean()
                  .exec()
            : [];
        // A period's price is quoted before its row exists: the checkout creates the row, so a screen that
        // only showed `row.amountMinor` left the start button disabled for every agency that had not paid yet
        // (found by the subscription browser journey). The row still snapshots the price when it is created, so
        // a later fee version never re-prices a period that was already quoted or paid.
        // Quoted at the price in force now, which is what the checkout will charge when it starts.
        const quotedMinor = row ? null : await this.quotedPrice(new Date());
        return {
            ...gate,
            period: { start: start.toISOString(), end: end.toISOString() },
            amountMinor: row?.amountMinor ?? quotedMinor,
            /** The provider boundary: no recurring charge exists, so collection is manual each period. */
            capability: {
                recurring: false,
                manualCollection: true,
                note: "The Sandbox cannot charge on a schedule. Each period is paid by a checkout the agency starts; there is no automatic renewal.",
            },
            subscription: row
                ? {
                      id: row._id.toString(),
                      plan: row.plan,
                      status: row.status,
                      paymentStatus: row.paymentStatus,
                      amountMinor: row.amountMinor,
                      periodStart: row.periodStart.toISOString(),
                      periodEnd: row.periodEnd.toISOString(),
                      paidAt: row.paidAt?.toISOString() ?? null,
                      sandbox: row.sandbox,
                  }
                : null,
            payments: intents.map((intent) => ({
                id: intent._id.toString(),
                orderId: intent.orderId,
                providerOrderId: intent.providerOrderId ?? null,
                status: intent.status,
                amountMinor: intent.amountMinor,
                currency: intent.currency,
                environment: intent.environment,
                sandbox: true,
                realMoneyReceived: false as const,
                checkoutUrl: intent.status === "pending" ? (intent.checkoutUrl ?? null) : null,
                createdAt: intent.createdAt.toISOString(),
                verifiedAt: intent.verifiedAt?.toISOString() ?? null,
            })),
        };
    }

    /**
     * Starts the sandbox checkout for the current period. Idempotent: an open pending attempt is returned
     * again instead of creating a second one, and a period already verified refuses a new attempt.
     */
    public async startPayment(
        agencyId: string,
        context: { readonly ip: string; readonly provider?: string | undefined },
    ): Promise<PaymentView> {
        const { start, end } = currentPeriod();
        // The price in force when the checkout starts; the period row snapshots it, so a later fee version
        // never re-prices a period that was already quoted.
        const amountMinor = await this.amountForPeriod(new Date());
        if (amountMinor < 1) {
            throw new PreconditionFailedError(
                "The subscription price must be at least 1 minor unit.",
            );
        }
        const id = new Types.ObjectId(agencyId);
        await SubscriptionModel.updateOne(
            { agencyId: id, periodStart: start },
            {
                $setOnInsert: {
                    agencyId: id,
                    plan: "demo_monthly",
                    amountMinor,
                    currency: "BDT",
                    status: "pending_payment",
                    paymentStatus: "unpaid",
                    periodStart: start,
                    periodEnd: end,
                    sandbox: true,
                },
            },
            { upsert: true },
        ).exec();
        return this.payments.startSubjectPayment({
            kind: "subscription_sandbox",
            subjectKey: `subscription:${agencyId}:${start.toISOString()}`,
            payerId: agencyId,
            agencyId,
            projectId: null,
            milestoneId: null,
            subscriptionPeriodStart: start,
            amountMinor,
            orderPrefix: "SWSUB",
            provider: context.provider,
            ip: context.ip,
        });
    }

    /**
     * Applies a verified subscription payment to the period. A sandbox verification marks the period
     * `sandbox_paid` and leaves the subscription `pending_payment` — it grants no paid entitlement. Only a
     * live-verified payment would activate the period, and no live payment is possible while the D-M14-01
     * gate is closed.
     */
    public async applyVerified(intentId: string, session?: ClientSession): Promise<void> {
        const run = async (s: ClientSession) => {
            const intent = await PaymentIntentModel.findById(intentId).session(s).exec();
            if (
                intent?.kind !== "subscription_sandbox" ||
                intent.status !== "verified" ||
                !intent.subscriptionPeriodStart
            ) {
                return;
            }
            // A sandbox verification never activates a paid entitlement: only a live-verified payment would,
            // and no live payment is possible while the D-M14-01 gate is closed.
            const live = intent.environment === "live";
            const row = await SubscriptionModel.findOneAndUpdate(
                {
                    agencyId: intent.agencyId,
                    periodStart: intent.subscriptionPeriodStart,
                    paymentIntentId: { $ne: intent._id },
                },
                {
                    $set: {
                        paymentIntentId: intent._id,
                        paidAt: intent.verifiedAt ?? new Date(),
                        sandbox: !live,
                        paymentStatus: live ? "paid" : "sandbox_paid",
                        ...(live ? { status: "active" } : {}),
                    },
                },
                { session: s, returnDocument: "after" },
            ).exec();
            if (!row) return;
            await this.audit.record(
                {
                    event: "money.subscription_payment_verified",
                    targetType: "subscription",
                    targetId: row._id,
                    metadata: {
                        amountMinor: row.amountMinor,
                        environment: intent.environment,
                        paymentStatus: row.paymentStatus,
                        simulation: demo_simulated_label,
                    },
                },
                { session: s },
            );
            await queueNotice(
                {
                    userId: intent.agencyId.toString(),
                    kind: "money.subscription_paid",
                    title: "Your subscription payment was recorded",
                    subtitle:
                        "This is a DEMO sandbox payment. No real money was charged and no paid entitlement was granted.",
                    key: `subscription:${row._id.toString()}:paid`,
                },
                s,
            );
        };
        if (session) return run(session);
        await withTransaction(run);
    }

    /** Staff view: every period row, newest first, so an operator can see who paid and who has not. */
    public async staffList(limit = 100) {
        const rows = await SubscriptionModel.find()
            .sort({ periodStart: -1, createdAt: -1 })
            .limit(limit)
            .lean()
            .exec();
        return rows.map((row) => ({
            id: row._id.toString(),
            agencyId: row.agencyId.toString(),
            plan: row.plan,
            amountMinor: row.amountMinor,
            currency: row.currency,
            status: row.status,
            paymentStatus: row.paymentStatus,
            periodStart: row.periodStart.toISOString(),
            periodEnd: row.periodEnd.toISOString(),
            paidAt: row.paidAt?.toISOString() ?? null,
            sandbox: row.sandbox,
            simulation: demo_simulated_label,
        }));
    }

    /** Cancels the current period's subscription row (the agency stops the manual collection). */
    public async cancel(agencyId: string, session: ClientSession) {
        const { start } = currentPeriod();
        const id = new Types.ObjectId(agencyId);
        const row = await SubscriptionModel.findOneAndUpdate(
            { agencyId: id, periodStart: start },
            { $set: { status: "cancelled", cancelledAt: new Date() } },
            { session, returnDocument: "after" },
        ).exec();
        if (!row) throw new NotFoundError("There is no subscription for this period.");
        if (row.paymentStatus === "paid") {
            throw new ConflictError("A paid period cannot be cancelled.");
        }
        await this.audit.record(
            {
                event: "money.subscription_cancelled",
                actorId: agencyId,
                targetType: "subscription",
                targetId: row._id,
                metadata: { periodStart: start.toISOString() },
            },
            { session },
        );
        return this.status(agencyId);
    }
}

export const subscriptionBillingService = new SubscriptionBillingService();
