import { Schema, model, type Types } from "mongoose";

export const user_token_purposes = ["password_reset", "data_export"] as const;
export type UserTokenPurpose = (typeof user_token_purposes)[number];

export interface UserTokenDoc {
    readonly _id: Types.ObjectId;
    userId: Types.ObjectId;
    purpose: UserTokenPurpose;
    tokenHash: string;
    expiresAt: Date;
    usedAt?: Date;
    createdAt: Date;
}

const userTokenSchema = new Schema<UserTokenDoc>(
    {
        userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        purpose: { type: String, enum: user_token_purposes, required: true },
        tokenHash: { type: String, required: true, unique: true },
        expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
        usedAt: Date,
    },
    {
        collection: "user_tokens",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);

userTokenSchema.index({ userId: 1, purpose: 1 });

export const UserTokenModel = model<UserTokenDoc>("UserToken", userTokenSchema);
