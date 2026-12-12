import { Schema, model, type Types } from "mongoose";

export const two_factor_challenge_kinds = ["verify", "enroll"] as const;
export type TwoFactorChallengeKind = (typeof two_factor_challenge_kinds)[number];

export interface StaffTwoFactorChallengeDoc {
    readonly _id: Types.ObjectId;
    staffId: Types.ObjectId;
    kind: TwoFactorChallengeKind;
    tokenHash: string;
    attemptsLeft: number;
    /** Encrypted secret waiting for its first correct code (enrolment only). */
    pendingSecret?: string;
    expiresAt: Date;
    createdAt: Date;
}

/** A password was right but the second factor is outstanding. No session exists yet. */
const schema = new Schema<StaffTwoFactorChallengeDoc>(
    {
        staffId: { type: Schema.Types.ObjectId, ref: "Staff", required: true },
        kind: { type: String, enum: two_factor_challenge_kinds, required: true },
        tokenHash: { type: String, required: true, unique: true },
        attemptsLeft: { type: Number, required: true, min: 0 },
        pendingSecret: { type: String, select: false },
        expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
    },
    {
        collection: "staff_two_factor_challenges",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);

schema.index({ staffId: 1 });

export const StaffTwoFactorChallengeModel = model<StaffTwoFactorChallengeDoc>(
    "StaffTwoFactorChallenge",
    schema,
);
