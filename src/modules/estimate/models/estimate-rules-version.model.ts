import { Schema, model, type Types } from "mongoose";
import {
    estimate_rule_keys,
    type EstimateRules,
} from "@modules/estimate/estimate-rules.constants.js";

/**
 * One published version of the estimation rules (N-EST-03). Immutable. Version 1 is the built-in launch values and
 * has no row; the first published row is version 2.
 */
export interface EstimateRulesVersionDoc {
    readonly _id: Types.ObjectId;
    readonly version: number;
    readonly rules: EstimateRules;
    readonly checksum: string;
    readonly note: string | null;
    readonly draftedBy: Types.ObjectId;
    readonly publishedBy: Types.ObjectId;
    readonly publishedAt: Date;
}

const rulesSchema = Object.fromEntries(
    estimate_rule_keys.map((key) => [key, { type: Number, required: true }]),
);

const schema = new Schema<EstimateRulesVersionDoc>(
    {
        version: { type: Number, required: true, unique: true, min: 2 },
        rules: { type: new Schema({ ...rulesSchema }, { _id: false }), required: true },
        checksum: { type: String, required: true },
        note: { type: String, default: null },
        draftedBy: { type: Schema.Types.ObjectId, ref: "StaffUser", required: true },
        publishedBy: { type: Schema.Types.ObjectId, ref: "StaffUser", required: true },
        publishedAt: { type: Date, required: true, default: () => new Date() },
    },
    { collection: "estimate_rule_versions", versionKey: false, timestamps: false },
);

export const EstimateRulesVersionModel = model<EstimateRulesVersionDoc>(
    "EstimateRulesVersion",
    schema,
);
