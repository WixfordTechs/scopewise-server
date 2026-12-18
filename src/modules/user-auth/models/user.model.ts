import { Schema, model, type Types } from "mongoose";
import {
    user_languages,
    user_statuses,
    week_starts,
    type UserLanguage,
    type UserStatus,
    type WeekStart,
} from "@modules/user-auth/constants/user-auth.constants.js";

export interface UserPreferences {
    language?: UserLanguage;
    /** Language of generated output; follows `language` when unset. */
    outputLanguage?: UserLanguage;
    timezone?: string;
    weekStart?: WeekStart;
    notifications?: { productUpdates?: boolean; marketing?: boolean };
}

export interface UserDoc {
    readonly _id: Types.ObjectId;
    email: string;
    name: string;
    status: UserStatus;
    passwordHash?: string;
    googleSubject?: string;
    emailVerifiedAt?: Date;
    phone?: string;
    termsVersion: string;
    termsAcceptedAt: Date;
    lastLoginAt?: Date;
    passwordChangedAt?: Date;
    suspendedAt?: Date;
    /**
     * Why staff suspended the account (X-AUTH-05: "suspend and unsuspend with a reason, audited").
     * The same text is written to the audit event, so it must not carry client personal data.
     */
    suspensionReason?: string;
    preferences?: UserPreferences;
    deletionScheduledAt?: Date;
    erasedAt?: Date;
    createdAt: Date;
    updatedAt: Date;
}

/** The role is deliberately not here: see `user_roles` (UA-02). */
const userSchema = new Schema<UserDoc>(
    {
        email: { type: String, required: true, unique: true, trim: true, lowercase: true },
        name: { type: String, required: true, trim: true, maxlength: 120 },
        status: { type: String, enum: user_statuses, required: true, default: "pending" },
        passwordHash: { type: String, select: false },
        googleSubject: { type: String, trim: true, maxlength: 64 },
        emailVerifiedAt: Date,
        phone: { type: String, trim: true, maxlength: 32 },
        termsVersion: { type: String, required: true, maxlength: 40 },
        termsAcceptedAt: { type: Date, required: true },
        lastLoginAt: Date,
        passwordChangedAt: Date,
        suspendedAt: Date,
        suspensionReason: { type: String, trim: true, maxlength: 500 },
        // Nested paths without defaults: a partial update must not fill in the rest.
        preferences: {
            language: { type: String, enum: user_languages },
            outputLanguage: { type: String, enum: user_languages },
            timezone: { type: String, maxlength: 64 },
            weekStart: { type: String, enum: week_starts },
            notifications: {
                productUpdates: Boolean,
                marketing: Boolean,
            },
        },
        deletionScheduledAt: Date,
        erasedAt: Date,
    },
    { collection: "users", timestamps: true, versionKey: false },
);

userSchema.index({ deletionScheduledAt: 1 }, { sparse: true });
// Customer list paging (createdAt + _id tie-breaker, optional status filter).
userSchema.index({ createdAt: 1, _id: 1 });
userSchema.index({ status: 1, createdAt: 1, _id: 1 });
userSchema.index(
    { googleSubject: 1 },
    { unique: true, partialFilterExpression: { googleSubject: { $type: "string" } } },
);

export const UserModel = model<UserDoc>("User", userSchema);
