import { Schema, model, type Types } from "mongoose";

export interface StaffSessionDoc {
    readonly _id: Types.ObjectId;
    staffId: Types.ObjectId;
    tokenHash: string;
    lastSeenAt: Date;
    expiresAt: Date;
    userAgent?: string;
    revokedAt?: Date;
    revokeReason?: string;
    createdAt: Date;
    updatedAt: Date;
}

const staffSessionSchema = new Schema<StaffSessionDoc>(
    {
        staffId: { type: Schema.Types.ObjectId, ref: "Staff", required: true, index: true },
        tokenHash: { type: String, required: true, unique: true },
        lastSeenAt: { type: Date, required: true },
        expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
        userAgent: { type: String, maxlength: 200 },
        revokedAt: Date,
        revokeReason: { type: String, maxlength: 60 },
    },
    { collection: "staff_sessions", timestamps: true, versionKey: false },
);

export const StaffSessionModel = model<StaffSessionDoc>("StaffSession", staffSessionSchema);
