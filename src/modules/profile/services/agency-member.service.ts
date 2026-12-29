import { Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    ConflictError,
    InvalidIdError,
    NotFoundError,
    ValidationError,
} from "@shared/errors/app.error.js";
import {
    AgencyMemberModel,
    agency_member_limit,
    type AgencyMemberDoc,
    type AgencyMemberRole,
} from "@modules/profile/models/agency-member.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { resolveAgencyActor, resolveAgencyOwner } from "@modules/profile/services/agency-scope.js";
import type {
    AgencyMemberList,
    AgencyMemberView,
    ChangeAgencyMemberRoleInput,
    InviteAgencyMemberInput,
} from "@modules/profile/profile.schemas.js";

/**
 * Agency team membership (M7-T04, consent rules from X-AUTH-01 + the single-role model).
 *
 * The rules, and why each one exists:
 * - **Only the owner invites or removes.** A manager can edit the profile, but growing the team is a
 *   consent and billing boundary, so it stays with the owner.
 * - **An invitation is not a membership.** The row starts `invited` and becomes `active` only when the
 *   invited account accepts it — an owner cannot quietly attach someone to their agency.
 * - **The invitee must already have an account.** Inviting an unknown address would need an email token
 *   flow and a mailer; both are M12 (notifications), so this answers honestly instead of pretending.
 * - **One agency per person.** `findAgencyActor` relies on it, so a second active membership is refused.
 * - **The owner row is never editable or removable here**, so an agency cannot end up ownerless.
 */
export class AgencyMemberService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async list(userId: string, roles: readonly string[]): Promise<AgencyMemberList> {
        const actor = await resolveAgencyActor(userId, roles);
        await this.ensureOwnerRow(actor.agencyUserId);
        const rows = await AgencyMemberModel.find({
            agencyUserId: actor.agencyUserId,
            status: { $ne: "removed" },
        })
            .sort({ role: 1, invitedAt: 1 })
            .exec();
        return { members: rows.map(toView), viewerRole: actor.role };
    }

    public async invite(
        userId: string,
        roles: readonly string[],
        input: InviteAgencyMemberInput,
    ): Promise<AgencyMemberView> {
        const actor = await resolveAgencyOwner(userId, roles);
        await this.ensureOwnerRow(actor.agencyUserId);
        const email = input.email.trim().toLowerCase();

        const invitee = await UserModel.findOne({ email }).exec();
        if (!invitee) {
            // Honest limit: no account, no consent, and the email flow is M12.
            throw new ValidationError([
                {
                    field: "email",
                    message:
                        "No ScopeWise account uses that email yet. Ask them to sign up, then invite again.",
                },
            ]);
        }
        if (invitee._id.equals(actor.agencyUserId)) {
            throw new ValidationError([{ field: "email", message: "You are already the owner." }]);
        }

        const existing = await AgencyMemberModel.findOne({
            agencyUserId: actor.agencyUserId,
            userId: invitee._id,
        }).exec();
        if (existing && existing.status !== "removed") {
            throw new ConflictError(
                existing.status === "active"
                    ? "That person is already in your team."
                    : "That person already has a pending invitation.",
            );
        }

        const active = await AgencyMemberModel.countDocuments({
            agencyUserId: actor.agencyUserId,
            status: { $ne: "removed" },
        }).exec();
        if (active >= agency_member_limit) {
            throw new ValidationError([
                {
                    field: "members",
                    message: `A team holds at most ${agency_member_limit} people.`,
                },
            ]);
        }

        // Someone who already belongs to another agency cannot be added: one agency per person.
        const elsewhere = await AgencyMemberModel.findOne({
            userId: invitee._id,
            status: "active",
        }).exec();
        if (elsewhere) {
            throw new ConflictError("That person already acts for another agency.");
        }

        const doc = existing
            ? await AgencyMemberModel.findOneAndUpdate(
                  { _id: existing._id },
                  {
                      $set: {
                          role: input.role,
                          status: "invited",
                          invitedBy: new Types.ObjectId(userId),
                          invitedAt: new Date(),
                      },
                      $unset: { removedAt: "", joinedAt: "" },
                  },
                  { returnDocument: "after" },
              ).exec()
            : await AgencyMemberModel.create({
                  agencyUserId: actor.agencyUserId,
                  userId: invitee._id,
                  email,
                  role: input.role,
                  status: "invited",
                  invitedBy: new Types.ObjectId(userId),
                  invitedAt: new Date(),
              });
        if (!doc) throw new NotFoundError("The invitation could not be created.");

        await this.record(userId, "agency.member.invited", doc._id);
        return toView(doc);
    }

    public async changeRole(
        userId: string,
        roles: readonly string[],
        memberId: string,
        input: ChangeAgencyMemberRoleInput,
    ): Promise<AgencyMemberView> {
        const actor = await resolveAgencyOwner(userId, roles);
        const member = await this.loadMember(actor.agencyUserId, memberId);
        if (member.role === "owner") {
            throw new ValidationError([
                { field: "role", message: "The owner's role cannot be changed." },
            ]);
        }
        const doc = await AgencyMemberModel.findOneAndUpdate(
            { _id: member._id, agencyUserId: actor.agencyUserId },
            { $set: { role: input.role } },
            { returnDocument: "after" },
        ).exec();
        if (!doc) throw new NotFoundError("That team member does not exist.");

        await this.record(userId, "agency.member.role_changed", doc._id);
        return toView(doc);
    }

    public async remove(
        userId: string,
        roles: readonly string[],
        memberId: string,
    ): Promise<{ readonly removed: true }> {
        const actor = await resolveAgencyOwner(userId, roles);
        const member = await this.loadMember(actor.agencyUserId, memberId);
        if (member.role === "owner") {
            throw new ValidationError([
                { field: "member", message: "The owner cannot be removed from their own agency." },
            ]);
        }

        const doc = await AgencyMemberModel.findOneAndUpdate(
            { _id: member._id, agencyUserId: actor.agencyUserId },
            { $set: { status: "removed", removedAt: new Date() } },
            { returnDocument: "after" },
        ).exec();
        if (!doc) throw new NotFoundError("That team member does not exist.");

        await this.record(userId, "agency.member.removed", doc._id);
        return { removed: true };
    }

    /** The invitations waiting for **me** — the invited person's own view. */
    public async invitationsFor(
        userId: string,
    ): Promise<{ readonly invitations: readonly AgencyMemberView[] }> {
        const rows = await AgencyMemberModel.find({
            userId: toId(userId),
            status: "invited",
        })
            .sort({ invitedAt: 1 })
            .exec();
        return { invitations: rows.map(toView) };
    }

    /** Consenting to an invitation is the invitee's own act; the owner cannot do it for them. */
    public async accept(userId: string, memberId: string): Promise<AgencyMemberView> {
        const id = toId(userId);
        const member = await AgencyMemberModel.findOne({
            _id: toMemberId(memberId),
            userId: id,
        }).exec();
        if (!member) throw new NotFoundError("That invitation does not exist.");
        if (member.status === "active") return toView(member);
        if (member.status !== "invited") {
            throw new ConflictError("That invitation is no longer open.");
        }

        const elsewhere = await AgencyMemberModel.findOne({
            userId: id,
            status: "active",
        }).exec();
        if (elsewhere) throw new ConflictError("You already act for another agency.");

        const doc = await AgencyMemberModel.findOneAndUpdate(
            { _id: member._id, userId: id, status: "invited" },
            { $set: { status: "active", joinedAt: new Date() } },
            { returnDocument: "after" },
        ).exec();
        if (!doc) throw new ConflictError("That invitation is no longer open.");

        await this.record(userId, "agency.member.accepted", doc._id);
        return toView(doc);
    }

    public async decline(userId: string, memberId: string): Promise<{ readonly declined: true }> {
        const id = toId(userId);
        const { modifiedCount } = await AgencyMemberModel.updateOne(
            { _id: toMemberId(memberId), userId: id, status: "invited" },
            { $set: { status: "removed", removedAt: new Date() } },
        ).exec();
        if (modifiedCount === 0) throw new NotFoundError("That invitation does not exist.");

        await this.record(userId, "agency.member.declined", toMemberId(memberId));
        return { declined: true };
    }

    /** The owner's row is created lazily, so the list is complete even for an agency that never invited. */
    private async ensureOwnerRow(agencyUserId: Types.ObjectId): Promise<void> {
        const owner = await AgencyMemberModel.findOne({ agencyUserId, role: "owner" }).exec();
        if (owner) return;

        const profile = await AgencyProfileModel.findOne({ userId: agencyUserId }).exec();
        const user = await UserModel.findById(agencyUserId).exec();
        if (!profile || !user) return;

        await AgencyMemberModel.updateOne(
            { agencyUserId, userId: agencyUserId },
            {
                $setOnInsert: {
                    agencyUserId,
                    userId: agencyUserId,
                    email: user.email,
                    role: "owner",
                    status: "active",
                    invitedBy: agencyUserId,
                    invitedAt: new Date(),
                    joinedAt: new Date(),
                },
            },
            { upsert: true },
        ).exec();
    }

    private async loadMember(
        agencyUserId: Types.ObjectId,
        memberId: string,
    ): Promise<AgencyMemberDoc> {
        const member = await AgencyMemberModel.findOne({
            _id: toMemberId(memberId),
            agencyUserId,
            status: { $ne: "removed" },
        }).exec();
        // A membership of another agency is indistinguishable from a missing one.
        if (!member) throw new NotFoundError("That team member does not exist.");
        return member;
    }

    private async record(userId: string, field: string, memberId: Types.ObjectId): Promise<void> {
        await this.audit.record({
            event: "user.profile_updated",
            actorId: userId,
            targetType: "user",
            targetId: toId(userId),
            metadata: { fields: [field, memberId.toString()] },
        });
    }
}

const toId = (value: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError("userId is not a valid id");
    return new Types.ObjectId(value);
};

const toMemberId = (value: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError("memberId is not a valid id");
    return new Types.ObjectId(value);
};

const toView = (doc: AgencyMemberDoc): AgencyMemberView => ({
    id: doc._id.toString(),
    userId: doc.userId.toString(),
    email: doc.email,
    role: doc.role,
    status: doc.status,
    invitedAt: doc.invitedAt.toISOString(),
    joinedAt: doc.joinedAt?.toISOString() ?? null,
});

export const agencyMemberService = new AgencyMemberService();

/** `AgencyMemberRole` is re-exported so the schema file does not need to import the model. */
export type { AgencyMemberRole };
