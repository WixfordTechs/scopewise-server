import { Schema, model, type Types } from "mongoose";

export interface UserVerificationCodeDoc {
    readonly _id: Types.ObjectId;
    codeHash: string;
    codeExpiresAt: Date;
    failedAttempts: number;
    lastSentAt: Date;
    windowStartedAt: Date;
    sentInWindow: number;
    purgeAt: Date;
}

/** One row per pending user, keyed by the user id. Only the hash of the code is kept. */
const schema = new Schema<UserVerificationCodeDoc>(
    {
        _id: { type: Schema.Types.ObjectId, required: true },
        codeHash: { type: String, required: true },
        codeExpiresAt: { type: Date, required: true },
        failedAttempts: { type: Number, required: true, default: 0, min: 0 },
        lastSentAt: { type: Date, required: true },
        windowStartedAt: { type: Date, required: true },
        sentInWindow: { type: Number, required: true, min: 1 },
        purgeAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
    },
    { collection: "user_verification_codes", versionKey: false },
);

export const UserVerificationCodeModel = model<UserVerificationCodeDoc>(
    "UserVerificationCode",
    schema,
);
