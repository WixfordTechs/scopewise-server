import { Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { InvalidIdError, NotFoundError, ValidationError } from "@shared/errors/app.error.js";
import { MediaModel } from "@modules/media/models/media.model.js";
import {
    AgencyPortfolioItemModel,
    portfolio_limits,
    type AgencyPortfolioItemDoc,
} from "@modules/profile/models/portfolio-item.model.js";
import { flagOnRefusal } from "@modules/marketplace/services/contact-guard.js";
import { findContactInfo } from "@modules/profile/services/contact-info.js";
import { resolveAgencyActor, resolveAgencyWriter } from "@modules/profile/services/agency-scope.js";
import type {
    CreatePortfolioItemInput,
    PortfolioItemView,
    PortfolioList,
    UpdatePortfolioItemInput,
} from "@modules/profile/profile.schemas.js";

/**
 * Agency portfolio entries (M7-T05).
 *
 * Three rules are enforced here rather than trusted to the client:
 * 1. **Ownership.** Every query carries `agencyUserId` from the session, so another agency's `itemId`
 *    matches nothing and surfaces as 404 — the same answer as a missing item, which keeps ids from
 *    becoming an existence oracle.
 * 2. **File references belong to the caller.** A `mediaId` must be an active media row owned by this
 *    agency; otherwise a profile could display (or keep alive) a file it does not own.
 * 3. **Caps.** 12 entries per agency and 6 files per entry (M7 §4), enforced on write so no surface has
 *    to truncate silently.
 *
 * Free text passes the contact filter (X-MSG-01 + N-PROF-01 Q5): a portfolio is public, so "reach me at
 * …" in a caption is refused rather than published.
 */
export class PortfolioService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async list(userId: string, roles: readonly string[]): Promise<PortfolioList> {
        const actor = await resolveAgencyActor(userId, roles);
        const items = await AgencyPortfolioItemModel.find({ agencyUserId: actor.agencyUserId })
            .sort({ position: 1, createdAt: 1 })
            .exec();
        return { items: await Promise.all(items.map((item) => this.toView(item))) };
    }

    public async create(
        userId: string,
        roles: readonly string[],
        input: CreatePortfolioItemInput,
    ): Promise<PortfolioItemView> {
        const actor = await resolveAgencyWriter(userId, roles);
        const agencyUserId = actor.agencyUserId;
        await flagOnRefusal(agencyUserId.toString(), { location: "Portfolio" }, () =>
            assertNoContactInfo([input.title, input.summary, input.outcome, ...captionsOf(input)]),
        );

        const count = await AgencyPortfolioItemModel.countDocuments({ agencyUserId }).exec();
        if (count >= portfolio_limits.items) {
            throw new ValidationError(
                [
                    {
                        field: "portfolio",
                        message: `A portfolio holds at most ${portfolio_limits.items} entries.`,
                    },
                ],
                `The portfolio is full: at most ${portfolio_limits.items} entries.`,
            );
        }

        const media = await this.resolveMedia(agencyUserId, input);
        const item = await AgencyPortfolioItemModel.create({
            agencyUserId,
            position: input.position ?? count,
            title: input.title,
            ...(input.summary !== undefined &&
                input.summary !== null && { summary: input.summary }),
            ...(input.outcome !== undefined &&
                input.outcome !== null && { outcome: input.outcome }),
            domainKeys: uniqueKeys(input.domainKeys),
            skillKeys: uniqueKeys(input.skillKeys),
            media,
        });

        await this.record(userId, "portfolio.add", item._id);
        return this.toView(item);
    }

    public async update(
        userId: string,
        roles: readonly string[],
        itemId: string,
        input: UpdatePortfolioItemInput,
    ): Promise<PortfolioItemView> {
        const actor = await resolveAgencyWriter(userId, roles);
        const agencyUserId = actor.agencyUserId;
        const id = toItemId(itemId);
        await flagOnRefusal(agencyUserId.toString(), { location: "Portfolio" }, () =>
            assertNoContactInfo([input.title, input.summary, input.outcome, ...captionsOf(input)]),
        );

        const existing = await AgencyPortfolioItemModel.findOne({
            _id: id,
            agencyUserId,
        }).exec();
        if (!existing) throw new NotFoundError("That portfolio entry does not exist.");

        const media =
            input.media !== undefined ? await this.resolveMedia(agencyUserId, input) : undefined;
        const set: Record<string, unknown> = {};
        const unset: Record<string, unknown> = {};

        for (const key of ["title", "position"] as const) {
            if (input[key] !== undefined) set[key] = input[key];
        }
        for (const key of ["summary", "outcome"] as const) {
            if (input[key] === null) unset[key] = "";
            else if (input[key] !== undefined) set[key] = input[key];
        }
        if (input.domainKeys !== undefined) set.domainKeys = uniqueKeys(input.domainKeys);
        if (input.skillKeys !== undefined) set.skillKeys = uniqueKeys(input.skillKeys);
        if (media !== undefined) set.media = media;

        const updated = await AgencyPortfolioItemModel.findOneAndUpdate(
            { _id: id, agencyUserId },
            {
                ...(Object.keys(set).length > 0 && { $set: set }),
                ...(Object.keys(unset).length > 0 && { $unset: unset }),
            },
            { returnDocument: "after" },
        ).exec();
        if (!updated) throw new NotFoundError("That portfolio entry does not exist.");

        await this.record(userId, "portfolio.update", id);
        return this.toView(updated);
    }

    public async remove(
        userId: string,
        roles: readonly string[],
        itemId: string,
    ): Promise<{ readonly deleted: true }> {
        const actor = await resolveAgencyWriter(userId, roles);
        const id = toItemId(itemId);
        const { deletedCount } = await AgencyPortfolioItemModel.deleteOne({
            _id: id,
            agencyUserId: actor.agencyUserId,
        }).exec();
        if (deletedCount === 0) throw new NotFoundError("That portfolio entry does not exist.");

        await this.record(userId, "portfolio.remove", id);
        return { deleted: true };
    }

    /** Files must be active rows owned by this agency; anything else is a 400, not a silent drop. */
    private async resolveMedia(
        agencyUserId: Types.ObjectId,
        input: CreatePortfolioItemInput | UpdatePortfolioItemInput,
    ) {
        const requested = input.media ?? [];
        if (requested.length > portfolio_limits.files) {
            throw new ValidationError(
                [
                    {
                        field: "media",
                        message: `An entry can show at most ${portfolio_limits.files} files.`,
                    },
                ],
                "Too many files.",
            );
        }
        if (requested.length === 0) return [];

        const ids = requested.map((ref) => {
            if (!Types.ObjectId.isValid(ref.mediaId)) {
                throw new ValidationError([
                    { field: "media", message: "That file reference is not valid." },
                ]);
            }
            return new Types.ObjectId(ref.mediaId);
        });

        const rows = await MediaModel.find({
            _id: { $in: ids },
            ownerId: agencyUserId,
            status: "active",
            scope: "portfolio",
        }).exec();
        const byId = new Map(rows.map((row) => [row._id.toString(), row]));

        return requested.map((ref) => {
            const row = byId.get(ref.mediaId);
            if (!row) {
                // One answer for "not yours" and "does not exist": a reference is not an oracle.
                throw new ValidationError([
                    { field: "media", message: "That file is not one of your uploads." },
                ]);
            }
            return {
                mediaId: row._id,
                ...(ref.caption !== undefined && ref.caption !== null && { caption: ref.caption }),
            };
        });
    }

    private async toView(item: AgencyPortfolioItemDoc): Promise<PortfolioItemView> {
        const ids = item.media.map((ref) => ref.mediaId);
        const rows = ids.length > 0 ? await MediaModel.find({ _id: { $in: ids } }).exec() : [];
        const urlById = new Map(rows.map((row) => [row._id.toString(), row.url]));

        return {
            id: item._id.toString(),
            position: item.position,
            title: item.title,
            summary: item.summary ?? null,
            outcome: item.outcome ?? null,
            domainKeys: [...item.domainKeys],
            skillKeys: [...item.skillKeys],
            media: item.media.map((ref) => ({
                mediaId: ref.mediaId.toString(),
                caption: ref.caption ?? null,
                url: urlById.get(ref.mediaId.toString()) ?? null,
            })),
            createdAt: item.createdAt.toISOString(),
            updatedAt: item.updatedAt.toISOString(),
        };
    }

    /** The portfolio is a profile edit, so it rides on the approved profile audit event. */
    private async record(userId: string, field: string, itemId: Types.ObjectId): Promise<void> {
        await this.audit.record({
            event: "user.profile_updated",
            actorId: userId,
            targetType: "user",
            targetId: toId(userId),
            metadata: { fields: [field, itemId.toString()] },
        });
    }
}

const toId = (value: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError("userId is not a valid id");
    return new Types.ObjectId(value);
};

const toItemId = (value: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError("itemId is not a valid id");
    return new Types.ObjectId(value);
};

const uniqueKeys = (keys: string[] | undefined): string[] =>
    keys ? [...new Set(keys.map((key) => key.trim()))] : [];

const captionsOf = (
    input: CreatePortfolioItemInput | UpdatePortfolioItemInput,
): readonly string[] => (input.media ?? []).map((ref) => ref.caption ?? "").filter(Boolean);

const assertNoContactInfo = (values: readonly (string | null | undefined)[]): void => {
    for (const value of values) {
        if (!value) continue;
        const findings = findContactInfo(value);
        if (findings.length === 0) continue;
        throw new ValidationError(
            [
                {
                    field: "portfolio",
                    message: `Remove contact details (${findings[0]?.kind}) from this entry: a portfolio is public.`,
                },
            ],
            "This portfolio entry contains contact details that cannot be published.",
        );
    }
};

export const portfolioService = new PortfolioService();
