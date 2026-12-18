import { Schema, model, type Types } from "mongoose";

/**
 * Membership of one agency (M7-T04/T10, X-AUTH-01).
 *
 * The organisation key is the **owner's user id** (`agencyUserId`), which is also the agency profile's
 * owner. A membership row is how a second person acts for that agency — the thing X-AUTH-01 could not
 * express while every account was single-person.
 *
 * Two shapes worth noting:
 * - The owner has a row too (`role: "owner"`), created on first use, so every read of "who is in this
 *   agency" answers the same query instead of special-casing the owner.
 * - An invitation is a row with `status: "invited"`. It becomes `active` only when the invited person
 *   accepts it themselves: an owner may not add someone silently (consent), and the row keeps `invitedBy`
 *   so the consent trail survives.
 */

export const agency_member_roles = ["owner", "manager", "member"] as const;
export type AgencyMemberRole = (typeof agency_member_roles)[number];

export const agency_member_statuses = ["invited", "active", "removed"] as const;
export type AgencyMemberStatus = (typeof agency_member_statuses)[number];

/** A team this size is a marketplace seller, not an enterprise org chart. */
export const agency_member_limit = 20;

export interface AgencyMemberDoc {
    readonly _id: Types.ObjectId;
    /** The agency this row belongs to: the owner's user id. */
    readonly agencyUserId: Types.ObjectId;
    /** The account that holds the membership (always a real account: invites are by email to one). */
    userId: Types.ObjectId;
    email: string;
    role: AgencyMemberRole;
    status: AgencyMemberStatus;
    invitedBy: Types.ObjectId;
    invitedAt: Date;
    joinedAt?: Date;
    removedAt?: Date;
    createdAt: Date;
    updatedAt: Date;
}

const agencyMemberSchema = new Schema<AgencyMemberDoc>(
    {
        agencyUserId: { type: Schema.Types.ObjectId, required: true, index: true },
        userId: { type: Schema.Types.ObjectId, required: true, index: true },
        email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
        role: { type: String, enum: agency_member_roles, required: true, default: "member" },
        status: { type: String, enum: agency_member_statuses, required: true, default: "invited" },
        invitedBy: { type: Schema.Types.ObjectId, required: true },
        invitedAt: { type: Date, required: true, default: () => new Date() },
        joinedAt: Date,
        removedAt: Date,
    },
    { timestamps: true, versionKey: false },
);

/** One membership per person per agency. */
agencyMemberSchema.index({ agencyUserId: 1, userId: 1 }, { unique: true });
/** One person acts for one agency: the scope helper depends on this being single-valued. */
agencyMemberSchema.index({ userId: 1, status: 1 });

export const AgencyMemberModel = model<AgencyMemberDoc>(
    "AgencyMember",
    agencyMemberSchema,
    "agency_members",
);
