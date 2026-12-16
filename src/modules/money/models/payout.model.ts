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
    },
    { collection: "money_payouts", versionKey: false },
);
schema.index({ status: 1, requestedAt: -1 });
schema.index({ requestedAt: -1 });

export const PayoutModel = model<PayoutDoc>("MoneyPayout", schema);
