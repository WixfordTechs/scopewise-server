import { Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    BadRequestError,
    ForbiddenError,
    InvalidIdError,
    NotFoundError,
    ValidationError,
    VersionConflictError,
} from "@shared/errors/app.error.js";
import { ClientProfileModel } from "@modules/profile/models/client-profile.model.js";
import type { ClientProfileDoc } from "@modules/profile/models/client-profile.model.js";
import { findContactInfo } from "@modules/profile/services/contact-info.js";
import type {
    ClientProfileView,
    UpdateClientProfileInput,
} from "@modules/profile/profile.schemas.js";

/**
 * Client marketplace profile (M7-T02, N-PROF-01).
 *
 * Rules that come from approved decisions rather than from taste:
 * - **N-PROF-01 Q1**: `bio` exists and `typicalBudgetBand` is staff-only.
 * - **X-MSG-01 + N-PROF-01 Q5**: free text is refused when it carries contact data, because approval is
 *   per relationship and this endpoint has no relationship in context. The refusal names the field and
 *   never masks — a silent rewrite loses the user's text and hides the rule.
 * - **AUDIT-01**: the change is audited through the existing `user.profile_updated` event.
 * - **DS-11**: erasure keeps authored content and anonymises the person, so this service never
 *   hard-deletes; the erase job owns that (M16-T15).
 */
export class ClientProfileService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async get(userId: string, roles: readonly string[]): Promise<ClientProfileView> {
        assertClient(roles);
        const doc = await ClientProfileModel.findOne({ userId: toId(userId) }).exec();
        if (!doc) throw new NotFoundError("No marketplace profile has been saved yet.");
        return toView(doc);
    }

    /**
     * Creates the profile on the first save and updates it afterwards.
     *
     * `version` is required only when a profile already exists: a first save has nothing to conflict
     * with, and demanding a version the client cannot know would block onboarding for no reason.
     */
    public async upsert(
        userId: string,
        roles: readonly string[],
        input: UpdateClientProfileInput,
    ): Promise<ClientProfileView> {
        assertClient(roles);
        const id = toId(userId);
        assertNoContactInfo(input);

        const { set, unset } = splitUpdate(input);
        if (Object.keys(set).length === 0 && Object.keys(unset).length === 0) {
            throw new BadRequestError("Send at least one field to change.");
        }

        const existing = await ClientProfileModel.findOne({ userId: id }).exec();

        if (!existing) {
            const doc = await createFirst(id, set, unset);
            await this.record(userId, id, set, unset);
            return toView(doc);
        }

        if (input.version === undefined) {
            throw currentVersion(existing.version);
        }
        if (input.version !== existing.version) {
            throw currentVersion(existing.version);
        }

        const doc = await ClientProfileModel.findOneAndUpdate(
            { userId: id, version: input.version },
            {
                ...(Object.keys(set).length > 0 && { $set: set }),
                ...(Object.keys(unset).length > 0 && { $unset: unset }),
                $inc: { version: 1 },
            },
            { returnDocument: "after" },
        ).exec();

        if (!doc) {
            // Lost a race between the read and the write: report the version that is now current.
            const fresh = await ClientProfileModel.findOne({ userId: id }).exec();
            throw currentVersion(fresh?.version);
        }

        await this.record(userId, id, set, unset);
        return toView(doc);
    }

    private async record(
        userId: string,
        id: Types.ObjectId,
        set: Record<string, unknown>,
        unset: Record<string, unknown>,
    ): Promise<void> {
        await this.audit.record({
            event: "user.profile_updated",
            actorId: userId,
            targetType: "user",
            targetId: id,
            metadata: {
                fields: [...Object.keys(set), ...Object.keys(unset)].sort(),
            },
        });
    }
}

const toId = (value: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError("userId is not a valid id");
    return new Types.ObjectId(value);
};

const currentVersion = (version?: number): VersionConflictError =>
    new VersionConflictError(
        version === undefined
            ? "Version conflict"
            : `This profile was already saved. Reload it (current version is ${version}) before saving again.`,
    );

/** The marketplace profile belongs to clients; an agency has its own (M7-T03). */
const assertClient = (roles: readonly string[]): void => {
    if (!roles.includes("client")) {
        throw new ForbiddenError(
            "A marketplace client profile is only available to client accounts.",
        );
    }
};

/** Fields a person types freely; each one is checked for contact data before it is stored. */
const freeTextFields = ["displayName", "company", "country", "city", "bio"] as const;

const assertNoContactInfo = (input: UpdateClientProfileInput): void => {
    for (const field of freeTextFields) {
        const value = input[field];
        if (!value) continue;
        const findings = findContactInfo(value);
        if (findings.length === 0) continue;

        throw new ValidationError(
            [
                {
                    field,
                    message: `Remove contact details (${findings[0]?.kind}) from this field: they cannot be published before a bid is approved.`,
                },
            ],
            "This profile contains contact details that cannot be published.",
        );
    }
};

/** `null` clears a field, `undefined` leaves it alone — the difference matters for a PATCH. */
const splitUpdate = (input: UpdateClientProfileInput) => {
    const set: Record<string, unknown> = {};
    const unset: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
        if (key === "version") continue;
        if (value === null) unset[key] = "";
        else if (value !== undefined) set[key] = value;
    }
    return { set, unset };
};

const createFirst = async (
    id: Types.ObjectId,
    set: Record<string, unknown>,
    unset: Record<string, unknown>,
): Promise<ClientProfileDoc> => {
    if (Object.keys(unset).length > 0) {
        throw new ValidationError(
            [
                {
                    field: Object.keys(unset)[0] ?? "profile",
                    message: "Nothing to clear yet: save the profile first.",
                },
            ],
            "The profile does not exist yet.",
        );
    }
    if (typeof set.displayName !== "string") {
        throw new ValidationError(
            [{ field: "displayName", message: "A display name is required to create a profile." }],
            "A display name is required.",
        );
    }

    return ClientProfileModel.create({ userId: id, version: 1, ...set });
};

/** How much of the profile is filled in — a nudge in the UI, never an input to any ranking. */
const completenessOf = (doc: ClientProfileDoc): number => {
    const filled = [
        doc.displayName,
        doc.company,
        doc.country,
        doc.city,
        doc.bio,
        doc.timezone,
    ].filter((value) => value !== undefined && value !== null && value !== "").length;
    // Six fields, and only the six the client controls: completeness must never depend on a staff-only
    // column, or 100 % would be unreachable.
    return Math.round((filled / 6) * 100);
};

const toView = (doc: ClientProfileDoc): ClientProfileView => ({
    id: doc._id.toString(),
    version: doc.version,
    displayName: doc.displayName,
    company: doc.company ?? null,
    country: doc.country ?? null,
    city: doc.city ?? null,
    timezone: doc.timezone ?? null,
    bio: doc.bio ?? null,
    verification: {
        status: doc.verification.status,
        tier: doc.verification.tier,
        checks: { ...doc.verification.checks },
        submittedAt: doc.verification.submittedAt?.toISOString() ?? null,
        reviewedAt: doc.verification.reviewedAt?.toISOString() ?? null,
    },
    completeness: completenessOf(doc),
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
});

export const clientProfileService = new ClientProfileService();
