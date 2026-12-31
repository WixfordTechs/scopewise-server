import { Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    BadRequestError,
    ConflictError,
    NotFoundError,
    ValidationError,
    VersionConflictError,
} from "@shared/errors/app.error.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import type { AgencyProfileDoc } from "@modules/profile/models/agency-profile.model.js";
import { flagOnRefusal } from "@modules/marketplace/services/contact-guard.js";
import { findContactInfo } from "@modules/profile/services/contact-info.js";
import { resolveAgencyActor, resolveAgencyWriter } from "@modules/profile/services/agency-scope.js";
import { countCompletedProjects } from "@modules/profile/services/agency-stats.service.js";
import { ReviewModel } from "@modules/delivery/models/review.model.js";
import type {
    AgencyProfilePublic,
    AgencyProfileView,
    UpdateAgencyProfileInput,
} from "@modules/profile/profile.schemas.js";

/**
 * Agency marketplace profile (M7-T03, N-PROF-01).
 *
 * Decisions this service implements rather than assumes:
 * - **Q2**: the public URL is a unique `slug`, generated from the agency name on the first save. A later
 *   change is a deliberate `slug` write; the old slug is never reused, so links do not silently point at
 *   someone else.
 * - **Q3/Q4**: `stack`, `domains` and `skills` hold taxonomy **keys**, de-duplicated and capped, so the
 *   admin-editable vocabulary stays the single source of labels.
 * - **Q6**: `rateRange` and `references` are staff-only. They are returned to the owner (who maintains
 *   them) and to staff, never on the public mapper.
 * - **X-MSG-01 + Q5**: free text is refused if it carries contact data, exactly as for clients.
 * - **X-FIN-04**: every amount is an integer in minor units; nothing is rounded or converted here.
 */
export class AgencyProfileService {
    constructor(private readonly audit: AuditService = auditService) {}

    /**
     * M7-T10: the profile belongs to the **agency**, not to whichever account is signed in, so a team
     * member reads the agency's profile (and a manager edits it) through the membership scope.
     */
    public async get(userId: string, roles: readonly string[]): Promise<AgencyProfileView> {
        const actor = await resolveAgencyActor(userId, roles);
        const doc = await AgencyProfileModel.findOne({ userId: actor.agencyUserId }).exec();
        if (!doc) throw new NotFoundError("No agency profile has been saved yet.");
        return toView(doc, await countCompletedProjects(doc.userId));
    }

    /** Public marketplace view by slug: no rates, no verification internals, includes the completed count. */
    public async publicBySlug(slug: string): Promise<AgencyProfilePublic> {
        const normalized = slug.trim().toLowerCase();
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalized)) {
            throw new NotFoundError("That agency profile does not exist.");
        }
        const doc = await AgencyProfileModel.findOne({ slug: normalized }).exec();
        if (!doc) throw new NotFoundError("That agency profile does not exist.");
        const [completedProjects, stats, recent] = await Promise.all([
            countCompletedProjects(doc.userId),
            ReviewModel.aggregate<{ n: number; avg: number }>([
                { $match: { agencyId: doc.userId, status: "published" } },
                { $group: { _id: null, n: { $sum: 1 }, avg: { $avg: "$stars" } } },
            ]).exec(),
            ReviewModel.find({ agencyId: doc.userId, status: "published" })
                .sort({ createdAt: -1, _id: -1 })
                .limit(5)
                .select({ stars: 1, text: 1, createdAt: 1 })
                .lean()
                .exec(),
        ]);
        const summary = stats[0];
        return toPublicView(doc, completedProjects, {
            count: summary?.n ?? 0,
            // One decimal, so a five-star average does not read as a long float.
            average: summary ? Math.round(summary.avg * 10) / 10 : null,
            recent: recent.map((r) => ({
                stars: r.stars,
                text: r.text,
                at: r.createdAt.toISOString(),
            })),
        });
    }

    /**
     * The one staff read of an agency's profile, shared by CRM, moderation and vetting screens so none of them keeps
     * its own copy. Includes the staff-only `rateRange` (N-PROF-01 Q6). A missing profile is a 404.
     */
    public async forStaff(agencyUserId: string): Promise<AgencyProfileView> {
        if (!Types.ObjectId.isValid(agencyUserId)) {
            throw new NotFoundError("That agency does not exist.");
        }
        const doc = await AgencyProfileModel.findOne({
            userId: new Types.ObjectId(agencyUserId),
        }).exec();
        if (!doc) throw new NotFoundError("That agency has no profile yet.");
        return toView(doc, await countCompletedProjects(doc.userId));
    }

    public async upsert(
        userId: string,
        roles: readonly string[],
        input: UpdateAgencyProfileInput,
    ): Promise<AgencyProfileView> {
        const actor = await resolveAgencyWriter(userId, roles);
        const id = actor.agencyUserId;
        await flagOnRefusal(id.toString(), { location: "Profile" }, () =>
            assertNoContactInfo(input),
        );

        const { set, unset } = splitUpdate(input);
        if (Object.keys(set).length === 0 && Object.keys(unset).length === 0) {
            throw new BadRequestError("Send at least one field to change.");
        }

        const existing = await AgencyProfileModel.findOne({ userId: id }).exec();
        if (existing) {
            if (input.version === undefined) throw currentVersion(existing.version);
            if (input.version !== existing.version) throw currentVersion(existing.version);
            if (typeof set.slug === "string") await this.assertSlugFree(set.slug, id);
            const doc = await this.update(id, existing.version, set, unset);
            await this.record(userId, id, set, unset);
            return toView(doc, await countCompletedProjects(doc.userId));
        }

        if (typeof set.agencyName !== "string") {
            throw new ValidationError(
                [
                    {
                        field: "agencyName",
                        message: "An agency name is required to create a profile.",
                    },
                ],
                "An agency name is required.",
            );
        }
        const slug =
            typeof set.slug === "string" ? set.slug : await this.uniqueSlug(set.agencyName);
        await this.assertSlugFree(slug, id);
        const doc = await this.create(id, { ...set, slug }, unset);
        await this.record(userId, id, { ...set, slug }, unset);
        return toView(doc, await countCompletedProjects(doc.userId));
    }

    private async create(
        id: Types.ObjectId,
        set: Record<string, unknown>,
        unset: Record<string, unknown>,
    ): Promise<AgencyProfileDoc> {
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
        return AgencyProfileModel.create({ userId: id, version: 1, ...set });
    }

    private async update(
        id: Types.ObjectId,
        version: number,
        set: Record<string, unknown>,
        unset: Record<string, unknown>,
    ): Promise<AgencyProfileDoc> {
        const doc = await AgencyProfileModel.findOneAndUpdate(
            { userId: id, version },
            {
                ...(Object.keys(set).length > 0 && { $set: set }),
                ...(Object.keys(unset).length > 0 && { $unset: unset }),
                $inc: { version: 1 },
            },
            { returnDocument: "after" },
        ).exec();

        if (!doc) {
            const fresh = await AgencyProfileModel.findOne({ userId: id }).exec();
            throw currentVersion(fresh?.version);
        }
        return doc;
    }

    /** Q2: the public address must be unique; a person's profile must not steal another's URL. */
    private async assertSlugFree(slug: string, ownerId: Types.ObjectId): Promise<void> {
        const taken = await AgencyProfileModel.findOne({ slug }).exec();
        if (taken && !taken.userId.equals(ownerId)) {
            throw new ConflictError("That public address is already taken. Choose another slug.");
        }
    }

    /** Derives a free slug from the name, adding `-2`, `-3`… only when the plain one is taken. */
    private async uniqueSlug(agencyName: string): Promise<string> {
        const base = slugify(agencyName);
        if (base.length < 3) {
            throw new ValidationError(
                [
                    {
                        field: "slug",
                        message: "Set a public address: the name is too short to build one.",
                    },
                ],
                "A public address is needed.",
            );
        }

        let candidate = base;
        for (let suffix = 2; suffix <= 50; suffix += 1) {
            const taken = await AgencyProfileModel.exists({ slug: candidate });
            if (!taken) return candidate;
            candidate = `${base}-${suffix}`;
        }
        throw new ConflictError("Could not find a free public address for that name.");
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
            metadata: { fields: [...Object.keys(set), ...Object.keys(unset)].sort() },
        });
    }
}

/** URL-safe: lowercase words joined by single dashes, accents stripped. */
export const slugify = (value: string): string =>
    value
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 120);

const currentVersion = (version?: number): VersionConflictError =>
    new VersionConflictError(
        version === undefined
            ? "Version conflict"
            : `This profile was already saved. Reload it (current version is ${version}) before saving again.`,
    );

const freeTextFields = ["agencyName", "city", "country", "summary"] as const;

const assertNoContactInfo = (input: UpdateAgencyProfileInput): void => {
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

/** Arrays arrive as keys; de-duplicate so the same stack twice is not stored twice. */
const uniqueKeys = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? [...new Set(value.map((key) => String(key).trim()))] : undefined;

const splitUpdate = (input: UpdateAgencyProfileInput) => {
    const set: Record<string, unknown> = {};
    const unset: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
        if (key === "version") continue;
        if (value === null) {
            unset[key] = "";
            continue;
        }
        if (value === undefined) continue;
        if (key === "stack" || key === "domains" || key === "skills") {
            set[key] = uniqueKeys(value) ?? [];
            continue;
        }
        if (key === "capacity" && value !== null) {
            const capacity = value as { concurrentProjects: number; availableFrom?: string | null };
            set.capacity = {
                concurrentProjects: capacity.concurrentProjects,
                ...(capacity.availableFrom && { availableFrom: new Date(capacity.availableFrom) }),
            };
            continue;
        }
        set[key] = value;
    }
    return { set, unset };
};

const completenessOf = (doc: AgencyProfileDoc): number => {
    const filled = [
        doc.agencyName,
        doc.city,
        doc.country,
        doc.summary,
        doc.stack.length > 0 ? doc.stack : undefined,
        doc.domains.length > 0 ? doc.domains : undefined,
        doc.minimumProjectMinor,
        doc.capacity?.concurrentProjects,
        doc.teamSize,
    ].filter((value) => value !== undefined && value !== null && value !== "").length;
    return Math.round((filled / 9) * 100);
};

const toView = (doc: AgencyProfileDoc, completedProjects: number): AgencyProfileView => ({
    id: doc._id.toString(),
    version: doc.version,
    slug: doc.slug,
    publicUrl: `/agencies/${doc.slug}`,
    agencyName: doc.agencyName,
    city: doc.city ?? null,
    country: doc.country ?? null,
    tier: doc.tier,
    completedProjects,
    stack: [...doc.stack],
    domains: [...doc.domains],
    skills: [...doc.skills],
    minimumProjectMinor: doc.minimumProjectMinor ?? null,
    rateRange: doc.rateRange
        ? { minMinor: doc.rateRange.minMinor, maxMinor: doc.rateRange.maxMinor }
        : null,
    capacity: doc.capacity
        ? {
              concurrentProjects: doc.capacity.concurrentProjects,
              availableFrom: doc.capacity.availableFrom?.toISOString() ?? null,
          }
        : null,
    teamSize: doc.teamSize ?? null,
    yearsActive: doc.yearsActive ?? null,
    summary: doc.summary ?? null,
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

const toPublicView = (
    doc: AgencyProfileDoc,
    completedProjects: number,
    reviews: AgencyProfilePublic["reviews"],
): AgencyProfilePublic => ({
    slug: doc.slug,
    agencyName: doc.agencyName,
    city: doc.city ?? null,
    country: doc.country ?? null,
    tier: doc.tier,
    completedProjects,
    stack: [...doc.stack],
    domains: [...doc.domains],
    skills: [...doc.skills],
    minimumProjectMinor: doc.minimumProjectMinor ?? null,
    capacity: doc.capacity
        ? {
              concurrentProjects: doc.capacity.concurrentProjects,
              availableFrom: doc.capacity.availableFrom?.toISOString() ?? null,
          }
        : null,
    teamSize: doc.teamSize ?? null,
    yearsActive: doc.yearsActive ?? null,
    summary: doc.summary ?? null,
    verificationStatus: doc.verification.status,
    reviews,
});

export const agencyProfileService = new AgencyProfileService();
