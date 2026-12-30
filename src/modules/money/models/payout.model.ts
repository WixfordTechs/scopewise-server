import { Schema, model, type Types } from "mongoose";
import { payout_statuses, type PayoutStatus } from "@modules/money/money.constants.js";

/**
 * An agency's withdrawal request (F-07). The method fields are a snapshot taken when the request was made; the
 * payout-method store and its verification flow are not built yet, so `methodVerified` is false unless the caller
 * can prove otherwise, and the check shows blocked.
 */
export interface PayoutDoc {
    readonly _id: Types.ObjectId;
    agencyId: Types.ObjectId;
    amountMinor: number;
    method: string;
    accountName: string;
    methodVerified: boolean;
    status: PayoutStatus;
    requestedAt: Date;
    sentAt: Date | null;
    paidAt: Date | null;
    approvedBy: Types.ObjectId | null;
    reason: string | null;
    askedAt: Date | null;
    /**
     * How many times the transfer was attempted. A failed payout returns to `review` for a retry with the
     * counter incremented, so a repeated failure is visible instead of being silently looped.
     */
    attempts: number;
    /** Last failure reason reported for the transfer (bounded label, never a provider payload). */
    lastFailureReason: string | null;
    /** True when the payout was executed by the deterministic simulated operation, never a real transfer. */
    simulated: boolean;
    /** `DEMO_SIMULATED` when `simulated` is true. */
    simulation: string | null;
    /** Deterministic reconciliation reference for this payout (simulated while no partner feed exists). */
    reconciliationRef: string | null;
    /** Idempotency key of the agency's request; a replay of the same key returns the same payout. */
    idempotencyKey: string | null;
}

const schema = new Schema<PayoutDoc>(
    {
        agencyId: { type: Schema.Types.ObjectId, required: true, index: true },
        amountMinor: { type: Number, required: true, min: 1, validate: Number.isInteger },
        method: { type: String, required: true, maxlength: 60 },
        accountName: { type: String, required: true, maxlength: 120 },
        methodVerified: { type: Boolean, default: false },
        status: { type: String, enum: payout_statuses, default: "review" },
        requestedAt: { type: Date, default: () => new Date() },
        sentAt: { type: Date, default: null },
        paidAt: { type: Date, default: null },
        approvedBy: { type: Schema.Types.ObjectId, default: null },
        reason: { type: String, default: null, maxlength: 500 },
        askedAt: { type: Date, default: null },
        attempts: { type: Number, default: 0, min: 0 },
        lastFailureReason: { type: String, default: null, maxlength: 120 },
        simulated: { type: Boolean, default: false },
        simulation: { type: String, default: null, maxlength: 40 },
        reconciliationRef: { type: String, default: null, maxlength: 160 },
        idempotencyKey: { type: String, default: null, maxlength: 160 },
    },
    { collection: "money_payouts", versionKey: false },
);
schema.index({ status: 1, requestedAt: -1 });
schema.index({ requestedAt: -1 });
schema.index(
    { idempotencyKey: 1 },
    { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } },
);

export const PayoutModel = model<PayoutDoc>("MoneyPayout", schema);
