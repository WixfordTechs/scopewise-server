import { Schema, model, type Types } from "mongoose";
import { payment_environments, type PaymentEnvironment } from "@modules/money/payment.constants.js";

export const payment_intent_statuses = [
    "initializing",
    "pending",
    "verified",
    "failed",
    "cancelled",
] as const;
export type PaymentIntentStatus = (typeof payment_intent_statuses)[number];

/**
 * What a payment intent is for. A milestone funding, an agency subscription period and a sponsorship campaign
 * all go through the same provider-neutral initiation and verification; only the business subject differs.
 */
export const payment_intent_kinds = [
    "milestone_funding_sandbox",
    "subscription_sandbox",
    "sponsorship_sandbox",
] as const;
export type PaymentIntentKind = (typeof payment_intent_kinds)[number];

/**
 * A sandbox-only payment attempt (ShurjoPay local testing).
 *
 * It is deliberately separate from `money_funds` and the ledger: a verified sandbox transaction proves the
 * provider flow works, not that real money was received. `verifiedKey` is a partial unique key so at most
 * one sandbox attempt per subject can ever be verified, and `subjectKey` names that subject so a duplicate
 * open request can be detected without knowing the kind-specific collection.
 */
export interface PaymentIntentDoc {
    readonly _id: Types.ObjectId;
    kind: PaymentIntentKind;
    /** `milestone:<id>` | `subscription:<agencyId>:<periodStart>` | `sponsorship:<campaignId>`. */
    subjectKey: string;
    provider: string;
    environment: PaymentEnvironment;
    orderId: string;
    providerOrderId: string | null;
    checkoutUrl: string | null;
    /** Null for a subscription or sponsorship intent, which has no project or milestone. */
    milestoneId: Types.ObjectId | null;
    projectId: Types.ObjectId | null;
    clientId: Types.ObjectId;
    agencyId: Types.ObjectId;
    /** Set for a subscription intent: the period start of the period being paid for. */
    subscriptionPeriodStart?: Date | null;
    /** Set for a sponsorship intent: the campaign being paid for. */
    campaignId?: Types.ObjectId | null;
    amountMinor: number;
    currency: "BDT";
    status: PaymentIntentStatus;
    providerCode: string | null;
    providerTransactionId: string | null;
    /** Legacy field kept readable for records written by the first ShurjoPay sandbox release. */
    bankTransactionId?: string | null;
    providerMetadata: Record<string, string | number | boolean | null> | null;
    paymentMethod: string | null;
    failureReason: string | null;
    verifiedKey: string | null;
    initiatedAt: Date | null;
    verifiedAt: Date | null;
    failedAt: Date | null;
    cancelledAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
}

const schema = new Schema<PaymentIntentDoc>(
    {
        kind: {
            type: String,
            enum: payment_intent_kinds,
            required: true,
            default: "milestone_funding_sandbox",
        },
        subjectKey: { type: String, required: true, maxlength: 120, default: "" },
        provider: { type: String, required: true, trim: true, maxlength: 40 },
        environment: { type: String, enum: payment_environments, required: true },
        orderId: { type: String, required: true, unique: true, maxlength: 64 },
        providerOrderId: { type: String, default: null, maxlength: 120 },
        checkoutUrl: { type: String, default: null, maxlength: 2000 },
        milestoneId: { type: Schema.Types.ObjectId, default: null, index: true },
        projectId: { type: Schema.Types.ObjectId, default: null, index: true },
        clientId: { type: Schema.Types.ObjectId, required: true, index: true },
        agencyId: { type: Schema.Types.ObjectId, required: true },
        subscriptionPeriodStart: { type: Date, default: null },
        campaignId: { type: Schema.Types.ObjectId, default: null, index: true },
        amountMinor: { type: Number, required: true, min: 1, validate: Number.isInteger },
        currency: { type: String, enum: ["BDT"], required: true, default: "BDT" },
        status: {
            type: String,
            enum: payment_intent_statuses,
            required: true,
            default: "initializing",
        },
        providerCode: { type: String, default: null, maxlength: 20 },
        providerTransactionId: { type: String, default: null, maxlength: 160 },
        bankTransactionId: { type: String, default: null, maxlength: 160 },
        providerMetadata: { type: Schema.Types.Mixed, default: null },
        paymentMethod: { type: String, default: null, maxlength: 60 },
        failureReason: { type: String, default: null, maxlength: 80 },
        verifiedKey: { type: String, default: null, maxlength: 120 },
        initiatedAt: { type: Date, default: null },
        verifiedAt: { type: Date, default: null },
        failedAt: { type: Date, default: null },
        cancelledAt: { type: Date, default: null },
    },
    {
        collection: "money_payment_intents",
        timestamps: { createdAt: true, updatedAt: true },
        versionKey: false,
    },
);

schema.index(
    { providerOrderId: 1 },
    { unique: true, partialFilterExpression: { providerOrderId: { $type: "string" } } },
);
schema.index(
    { verifiedKey: 1 },
    { unique: true, partialFilterExpression: { verifiedKey: { $type: "string" } } },
);
schema.index({ provider: 1, environment: 1 });
schema.index({ projectId: 1, createdAt: -1, _id: -1 });
schema.index({ milestoneId: 1, createdAt: -1, _id: -1 });
schema.index({ subjectKey: 1, createdAt: -1, _id: -1 });

export const PaymentIntentModel = model<PaymentIntentDoc>("MoneyPaymentIntent", schema);
