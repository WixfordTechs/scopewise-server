import { Schema, model, type Types } from "mongoose";
import { fee_regions, fee_taxes, revenue_streams } from "@modules/money/money.constants.js";

/**
 * One version of a fee (F-09, X-FIN-02). `value` is basis points for the transaction fee and BDT minor units for
 * the others. Versions are never edited; a new one is scheduled with a future effective date.
 */
export interface FeeVersionDoc {
    readonly _id: Types.ObjectId;
    category: (typeof revenue_streams)[number];
    version: number;
    kind: "percent" | "fixed";
    value: number;
    unit: string;
    effectiveFrom: Date;
    tax: (typeof fee_taxes)[number];
    region: (typeof fee_regions)[number];
    keepExisting: boolean;
    createdBy: Types.ObjectId | null;
    createdAt: Date;
}

const schema = new Schema<FeeVersionDoc>(
    {
        category: { type: String, enum: revenue_streams, required: true },
        version: { type: Number, required: true, min: 1 },
        kind: { type: String, enum: ["percent", "fixed"], required: true },
        value: { type: Number, required: true, min: 0, validate: Number.isInteger },
        unit: { type: String, required: true, maxlength: 40 },
        effectiveFrom: { type: Date, required: true },
        tax: { type: String, enum: fee_taxes, required: true },
        region: { type: String, enum: fee_regions, required: true },
        keepExisting: { type: Boolean, default: true },
        createdBy: { type: Schema.Types.ObjectId, default: null },
    },
    {
        collection: "money_fee_versions",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
schema.index({ category: 1, version: 1 }, { unique: true });
schema.index({ category: 1, effectiveFrom: -1 });

export const FeeVersionModel = model<FeeVersionDoc>("MoneyFeeVersion", schema);
