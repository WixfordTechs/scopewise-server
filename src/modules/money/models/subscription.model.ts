import { Schema, model, type Types } from "mongoose";
import {
    subscription_plans,
    subscription_statuses,
    type SubscriptionPlan,
    type SubscriptionStatus,
} from "@modules/money/money.constants.js";

/**
 * One agency's subscription period (R6-09).
 *
 * The ShurjoPay Sandbox has no recurring charge, so the lifecycle is **manual collection**: each period is
 * paid by a sandbox checkout the agency starts itself, and no schedule, mandate or automatic charge exists.
 * The billing lifecycle is still modelled so the entitlement, the period and the payment record are real
 * rows; only the money is not real, which the `sandbox` flag and the shared simulation label keep visible.
 */
export interface SubscriptionDoc {
    readonly _id: Types.ObjectId;
    agencyId: Types.ObjectId;
    plan: SubscriptionPlan;
    amountMinor: number;
    currency: "BDT";
    status: SubscriptionStatus;
    /**
     * The period's payment. `sandbox_paid` means the checkout completed in a Sandbox: it proves the flow works
     * and grants no paid entitlement, so the subscription itself stays `pending_payment`.
     */
    paymentStatus: "unpaid" | "sandbox_paid" | "paid";
    periodStart: Date;
    periodEnd: Date;
    paymentIntentId: Types.ObjectId | null;
    sandbox: boolean;
    paidAt: Date | null;
    cancelledAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
}

const schema = new Schema<SubscriptionDoc>(
    {
        agencyId: { type: Schema.Types.ObjectId, required: true, index: true },
        plan: { type: String, enum: subscription_plans, default: "demo_monthly" },
        amountMinor: { type: Number, required: true, min: 0, validate: Number.isInteger },
        currency: { type: String, enum: ["BDT"], default: "BDT" },
        status: { type: String, enum: subscription_statuses, default: "pending_payment" },
        paymentStatus: {
            type: String,
            enum: ["unpaid", "sandbox_paid", "paid"],
            default: "unpaid",
        },
        periodStart: { type: Date, required: true },
        periodEnd: { type: Date, required: true },
        paymentIntentId: { type: Schema.Types.ObjectId, default: null },
        sandbox: { type: Boolean, default: true },
        paidAt: { type: Date, default: null },
        cancelledAt: { type: Date, default: null },
    },
    {
        collection: "money_subscriptions",
        timestamps: { createdAt: true, updatedAt: true },
        versionKey: false,
    },
);
/** One subscription record per agency per period: a re-run of the checkout cannot create a second. */
schema.index({ agencyId: 1, periodStart: 1 }, { unique: true });
schema.index({ status: 1, periodEnd: 1 });

export const SubscriptionModel = model<SubscriptionDoc>("MoneySubscription", schema);
