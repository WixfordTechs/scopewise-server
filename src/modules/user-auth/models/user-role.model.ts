import { Schema, model, type Types } from "mongoose";
import { user_roles, type UserRole } from "@modules/user-auth/constants/user-auth.constants.js";

export interface UserRoleDoc {
    readonly _id: Types.ObjectId;
    userId: Types.ObjectId;
    role: UserRole;
    createdAt: Date;
}

/** One row per role a person holds. Today every user has exactly one (UA-02). */
const userRoleSchema = new Schema<UserRoleDoc>(
    {
        userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        role: { type: String, enum: user_roles, required: true },
    },
    {
        collection: "user_roles",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);

userRoleSchema.index({ userId: 1, role: 1 }, { unique: true });

export const UserRoleModel = model<UserRoleDoc>("UserRole", userRoleSchema);
