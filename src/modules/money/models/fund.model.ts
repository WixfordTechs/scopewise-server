import { Schema, model, type Types } from "mongoose";
import {
    fund_statuses,
    release_hows,
    type FundStatus,
    type ReleaseHow,
} from "@modules/money/money.constants.js";

/** Money held by the licensed partner for one milestone (X-FIN-01). The ledger holds the amounts; this holds the story. */
export interface FundDoc {
    readonly _id: Types.ObjectId;
    milestoneId: Types.ObjectId;
    projectId: Types.ObjectId;
    clientId: Types.ObjectId;
    agencyId: Types.ObjectId;
    amountMinor: number;
    via: string;
    partnerRef: string;
    fundedAt: Date;
    status: FundStatus;
    release: {
        how: ReleaseHow;
        agencyMinor: number;
        feeMinor: number;
        refundMinor: number;
        feeVersion: number | null;
        disputeId: Types.ObjectId | null;
        at: Date;
    } | null;
}

const schema = new Schema<FundDoc>(
    {
        milestoneId: { type: Schema.Types.ObjectId, required: true, unique: true },
        projectId: { type: Schema.Types.ObjectId, required: true },
        clientId: { type: Schema.Types.ObjectId, required: true },
        agencyId: { type: Schema.Types.ObjectId, required: true, index: true },
        amountMinor: { type: Number, required: true, min: 1, validate: Number.isInteger },
        via: { type: String, required: true, maxlength: 60 },
        partnerRef: { type: String, required: true, unique: true, maxlength: 120 },
        fundedAt: { type: Date, default: () => new Date() },
        status: { type: String, enum: fund_statuses, default: "held" },
        release: {
            type: new Schema(
                {
                    how: { type: String, enum: release_hows, required: true },
                    agencyMinor: { type: Number, required: true },
                    feeMinor: { type: Number, required: true },
                    refundMinor: { type: Number, required: true },
                    feeVersion: { type: Number, default: null },
                    disputeId: { type: Schema.Types.ObjectId, default: null },
                    at: { type: Date, required: true },
                },
                { _id: false },
            ),
            default: null,
        },
    },
    { collection: "money_funds", versionKey: false },
);
schema.index({ status: 1, fundedAt: -1 });
schema.index({ fundedAt: -1 });

export const FundModel = model<FundDoc>("MoneyFund", schema);
