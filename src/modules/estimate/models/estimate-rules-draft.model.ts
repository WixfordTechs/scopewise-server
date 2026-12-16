import { Schema, model, type Types } from "mongoose";
import {
    estimate_rule_keys,
    type EstimateRules,
} from "@modules/estimate/estimate-rules.constants.js";

/** The single draft of the estimation rules (N-EST-03). Compare-and-set on `version`; `updatedBy` is who saved it last. */
export interface EstimateRulesDraftDoc {
    readonly _id: Types.ObjectId;
    readonly singleton: "draft";
    rules: EstimateRules;
    version: number;
    updatedBy: Types.ObjectId;
    updatedAt: Date;
}

const rulesSchema = Object.fromEntries(
    estimate_rule_keys.map((key) => [key, { type: Number, required: true }]),
);

const schema = new Schema<EstimateRulesDraftDoc>(
    {
        singleton: { type: String, required: true, unique: true, enum: ["draft"] },
        rules: { type: new Schema({ ...rulesSchema }, { _id: false }), required: true },
        version: { type: Number, required: true, default: 1, min: 1 },
        updatedBy: { type: Schema.Types.ObjectId, ref: "StaffUser", required: true },
        updatedAt: { type: Date, required: true, default: () => new Date() },
    },
    { collection: "estimate_rule_drafts", versionKey: false, timestamps: false },
);

export const EstimateRulesDraftModel = model<EstimateRulesDraftDoc>("EstimateRulesDraft", schema);
