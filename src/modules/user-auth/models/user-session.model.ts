import { Schema, model, type Types } from "mongoose";

export interface UserSessionDoc {
    readonly _id: Types.ObjectId;
    userId: Types.ObjectId;
    tokenHash: string;
    persistent: boolean;
    lastSeenAt: Date;
    expiresAt: Date;
    userAgent?: string;
    revokedAt?: Date;
    revokeReason?: string;
    createdAt: Date;
    updatedAt: Date;
}

const userSessionSchema = new Schema<UserSessionDoc>(
    {
        userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
        tokenHash: { type: String, required: true, unique: true },
        persistent: { type: Boolean, required: true },
        lastSeenAt: { type: Date, required: true },
        expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
        userAgent: { type: String, maxlength: 200 },
        revokedAt: Date,
        revokeReason: { type: String, maxlength: 60 },
    },
    { collection: "user_sessions", timestamps: true, versionKey: false },
);

export const UserSessionModel = model<UserSessionDoc>("UserSession", userSessionSchema);
