import { Schema, model, type Types } from "mongoose";
import {
    default_idle_timeout_minutes,
    idle_timeout_options_minutes,
    staff_roles,
    staff_statuses,
    type StaffRole,
    type StaffStatus,
} from "@modules/staff-auth/constants/staff-auth.constants.js";

export interface StaffDoc {
    readonly _id: Types.ObjectId;
    email: string;
    name?: string;
    role: StaffRole;
    status: StaffStatus;
    passwordHash?: string;
    sessionIdleMinutes: number;
    twoFactorEnabled: boolean;
    /** AES-256-GCM sealed TOTP secret (SA-27). */
    twoFactorSecret: string | null;
    twoFactorLastStep?: number;
    twoFactorRecoveryHashes?: string[];
    lastLoginAt?: Date;
    passwordChangedAt?: Date;
    suspendedAt?: Date;
    invitedBy?: Types.ObjectId;
    createdAt: Date;
    updatedAt: Date;
}

const staffSchema = new Schema<StaffDoc>(
    {
        email: { type: String, required: true, unique: true, trim: true, lowercase: true },
        name: { type: String, trim: true, maxlength: 120 },
        role: { type: String, enum: staff_roles, required: true },
        status: { type: String, enum: staff_statuses, required: true, default: "invited" },
        passwordHash: { type: String, select: false },
        sessionIdleMinutes: {
            type: Number,
            enum: idle_timeout_options_minutes,
            default: default_idle_timeout_minutes,
        },
        twoFactorEnabled: { type: Boolean, default: false },
        twoFactorSecret: { type: String, default: null, select: false },
        twoFactorLastStep: { type: Number, select: false },
        twoFactorRecoveryHashes: { type: [String], select: false, default: undefined },
        lastLoginAt: Date,
        passwordChangedAt: Date,
        suspendedAt: Date,
        invitedBy: { type: Schema.Types.ObjectId, ref: "Staff" },
    },
    { collection: "staff", timestamps: true, versionKey: false },
);

staffSchema.index({ role: 1, status: 1 });

export const StaffModel = model<StaffDoc>("Staff", staffSchema);
