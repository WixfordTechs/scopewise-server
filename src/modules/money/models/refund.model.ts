import { Schema, model, type Types } from "mongoose";
import { refund_statuses } from "@modules/money/money.constants.js";

export interface RefundDoc {
    readonly _id: Types.ObjectId;
    fundId: Types.ObjectId;
    clientId: Types.ObjectId;
    amountMinor: number;
    why: string;
    status: (typeof refund_statuses)[number];
    createdAt: Date;
    confirmedBy: Types.ObjectId | null;
    confirmedAt: Date | null;
}

const schema = new Schema<RefundDoc>(
    {
        fundId: { type: Schema.Types.ObjectId, required: true, unique: true },
        clientId: { type: Schema.Types.ObjectId, required: true },
        amountMinor: { type: Number, required: true, min: 1, validate: Number.isInteger },
        why: { type: String, required: true, maxlength: 200 },
        status: { type: String, enum: refund_statuses, default: "processing" },
        confirmedBy: { type: Schema.Types.ObjectId, default: null },
        confirmedAt: { type: Date, default: null },
    },
    {
        collection: "money_refunds",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);

schema.index({ createdAt: -1 });

export const RefundModel = model<RefundDoc>("MoneyRefund", schema);
