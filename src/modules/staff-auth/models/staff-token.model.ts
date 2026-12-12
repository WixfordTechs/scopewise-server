import { Schema, model, type Types } from "mongoose";
import {
    staff_token_purposes,
    staff_token_retention_seconds,
    type StaffTokenPurpose,
} from "@modules/staff-auth/constants/staff-auth.constants.js";

export interface StaffTokenDoc {
    readonly _id: Types.ObjectId;
    staffId: Types.ObjectId;
    purpose: StaffTokenPurpose;
    tokenHash: string;
    expiresAt: Date;
    usedAt?: Date;
    expiryAuditedAt?: Date;
    createdAt: Date;
}

const staffTokenSchema = new Schema<StaffTokenDoc>(
    {
        staffId: { type: Schema.Types.ObjectId, ref: "Staff", required: true },
        purpose: { type: String, enum: staff_token_purposes, required: true },
        tokenHash: { type: String, required: true, unique: true },
        expiresAt: {
            type: Date,
            required: true,
            index: { expireAfterSeconds: staff_token_retention_seconds },
        },
        usedAt: Date,
        expiryAuditedAt: Date,
    },
    {
        collection: "staff_tokens",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);

staffTokenSchema.index({ staffId: 1, purpose: 1 });

export const StaffTokenModel = model<StaffTokenDoc>("StaffToken", staffTokenSchema);
