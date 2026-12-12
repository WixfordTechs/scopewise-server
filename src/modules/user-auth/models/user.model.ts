import { Schema, model, type Types } from "mongoose";
import {
    user_statuses,
    type UserStatus,
} from "@modules/user-auth/constants/user-auth.constants.js";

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
    },
    { collection: "users", timestamps: true, versionKey: false },
);

userSchema.index(
    { googleSubject: 1 },
    { unique: true, partialFilterExpression: { googleSubject: { $type: "string" } } },
);

export const UserModel = model<UserDoc>("User", userSchema);
