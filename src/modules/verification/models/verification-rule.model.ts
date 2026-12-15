import { Schema, model, type Types } from "mongoose";
import {
    eligibility_keys,
    eligibility_modes,
    eligibility_default_mode,
    type EligibilityKey,
    type EligibilityMode,
} from "@modules/verification/verification.constants.js";

/**
 * One eligibility rule (M8-T05, X-AUTH-03 (4)).
 *
 * The owner's answer is specific and this model keeps it literal: rules are set **per key** as
 * `block`/`warn`/`off`, the default is `warn`, and every change is versioned and audited. A row exists only
 * once somebody changes it — the six defaults are answered in code by `defaultModeOf`, so reading the rules
 * never has to write them (a GET that writes is a trap the next deployment inherits).
 */
export interface VerificationRuleDoc {
    readonly _id: Types.ObjectId;
    readonly key: EligibilityKey;
    mode: EligibilityMode;
    version: number;
    updatedBy?: Types.ObjectId;
    updatedAt: Date;
}

const ruleSchema = new Schema<VerificationRuleDoc>(
    {
        key: { type: String, enum: eligibility_keys, required: true, unique: true },
        mode: { type: String, enum: eligibility_modes, required: true },
        version: { type: Number, required: true, default: 1, min: 1 },
        updatedBy: { type: Schema.Types.ObjectId, ref: "StaffUser" },
        updatedAt: { type: Date, required: true, default: () => new Date() },
    },
    { collection: "verification_rules", versionKey: false, timestamps: false },
);

export const VerificationRuleModel = model<VerificationRuleDoc>("VerificationRule", ruleSchema);

/** X-AUTH-03 (4): the default when nobody has decided otherwise. */
export const defaultModeOf = (_key: EligibilityKey): EligibilityMode => eligibility_default_mode;
