import { Types } from "mongoose";
import { ForbiddenError, InvalidIdError } from "@shared/errors/app.error.js";
import {
    AgencyMemberModel,
    type AgencyMemberRole,
} from "@modules/profile/models/agency-member.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";

/**
 * Who is acting for which agency (M7-T10, split out of M6-T03).
 *
 * Before this existed, "act for an agency" could only mean "is the account that owns the profile", which
 * is what `canActFor` in the customer policy still says for every other module. This resolver is the one
 * place that answers the richer question, so a module never has to join membership tables itself:
 *
 * - the owner of the agency profile acts as `owner`;
 * - an **active** member acts with the role the owner gave them (`manager` or `member`);
 * - an invitation that has not been accepted grants nothing;
 * - a person who belongs to no agency is refused, unless they own an agency profile (then they are its
 *   owner even before a membership row exists).
 *
 * A user acts for **one** agency at a time. That is a deliberate limit of X-AUTH-01's single-role model:
 * freelancing for two agencies would need a workspace switcher and is not approved.
 */

export interface AgencyActor {
    readonly agencyUserId: Types.ObjectId;
    readonly role: AgencyMemberRole;
}

export interface AgencyWriter extends AgencyActor {
    readonly role: "owner" | "manager";
}

const toId = (value: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError("userId is not a valid id");
    return new Types.ObjectId(value);
};

/**
 * `null` when the person acts for no agency at all, so callers can answer 403 or 404 as they prefer.
 *
 * `roles` is the only input from the session: a person holding the `agency` role acts as the owner of
 * their **own** agency before a profile exists. Without that fallback the first save would be impossible
 * — the profile is what records the ownership, so it cannot also be the precondition for creating it.
 */
export const findAgencyActor = async (
    userId: string,
    roles: readonly string[] = [],
): Promise<AgencyActor | null> => {
    const id = toId(userId);

    const owned = await AgencyProfileModel.exists({ userId: id });
    if (owned) return { agencyUserId: id, role: "owner" };

    const membership = await AgencyMemberModel.findOne({ userId: id, status: "active" }).exec();
    if (membership) return { agencyUserId: membership.agencyUserId, role: membership.role };

    return roles.includes("agency") ? { agencyUserId: id, role: "owner" } : null;
};

/** Any member may look at the agency's own records. */
export const resolveAgencyActor = async (
    userId: string,
    roles: readonly string[] = [],
): Promise<AgencyActor> => {
    const actor = await findAgencyActor(userId, roles);
    if (!actor) {
        throw new ForbiddenError("This action needs an agency account or an agency membership.");
    }
    return actor;
};

/** Editing the profile and its portfolio is an owner/manager action; a `member` reads only. */
export const resolveAgencyWriter = async (
    userId: string,
    roles: readonly string[] = [],
): Promise<AgencyWriter> => {
    const actor = await resolveAgencyActor(userId, roles);
    if (actor.role === "member") {
        throw new ForbiddenError("Only the agency owner or a manager can change this.");
    }
    return { agencyUserId: actor.agencyUserId, role: actor.role };
};

/** Membership and invitations are the owner's alone: a manager cannot grow or shrink the team. */
export const resolveAgencyOwner = async (
    userId: string,
    roles: readonly string[] = [],
): Promise<AgencyActor> => {
    const actor = await resolveAgencyActor(userId, roles);
    if (actor.role !== "owner") {
        throw new ForbiddenError("Only the agency owner can manage team members.");
    }
    return actor;
};
