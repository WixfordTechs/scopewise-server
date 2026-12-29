import { createHash } from "node:crypto";
import { Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    ConflictError,
    NotFoundError,
    PreconditionFailedError,
    ValidationError,
} from "@shared/errors/app.error.js";
import { mapBriefToFeatures } from "@modules/library/library.mapping.js";
import {
    LibraryFeatureModel,
    type LibraryFeatureDoc,
} from "@modules/library/models/library-feature.model.js";
import {
    LibraryVersionModel,
    type LibraryVersionDoc,
    type LibraryVersionFeature,
} from "@modules/library/models/library-version.model.js";
import type {
    CreateLibraryFeatureInput,
    LibraryVersionsQuery,
    PublishLibraryInput,
    UpdateLibraryFeatureInput,
} from "@modules/library/library.schemas.js";

/**
 * The Feature Library (M9-T03), server-owned with staff editing.
 *
 * The shape is chosen so that history cannot be rewritten by accident:
 *
 * - staff edit **drafts** (`library_features`), one row per feature, each with its own version;
 * - `publish()` copies the whole draft into an immutable `library_versions` row and gives it the next number;
 * - the estimation engine reads a **published version**, never the draft — so a half-finished edit cannot move
 *   an estimate, and an estimate made last month can still be explained with the hours it was made from.
 *
 * `hasUnpublishedChanges` is answered by comparing checksums rather than keeping a "dirty" flag, because a flag
 * can be stale after a crash and a checksum cannot.
 */

const checksumOf = (features: readonly LibraryVersionFeature[]): string => {
    const canonical = [...features]
        .sort((left, right) => left.key.localeCompare(right.key))
        .map((feature) => [
            feature.key,
            feature.name,
            feature.category,
            feature.subcategory,
            feature.specialization ?? "",
            feature.hours.optimistic,
            feature.hours.mostLikely,
            feature.hours.pessimistic,
            feature.mvp ? 1 : 0,
            // Only when present, so versions published before aliases existed keep their checksum.
            ...((feature.aliases ?? []).length > 0 ? [[...(feature.aliases ?? [])].sort()] : []),
        ]);
    return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
};

const toPublishedShape = (doc: LibraryFeatureDoc): LibraryVersionFeature => ({
    key: doc.key,
    name: doc.name,
    category: doc.category,
    subcategory: doc.subcategory,
    specialization: doc.specialization ?? null,
    hours: {
        optimistic: doc.hours.optimistic,
        mostLikely: doc.hours.mostLikely,
        pessimistic: doc.hours.pessimistic,
    },
    mvp: doc.mvp,
    aliases: [...(doc.aliases ?? [])],
});

const toDraftView = (doc: LibraryFeatureDoc) => ({
    ...toPublishedShape(doc),
    version: doc.version,
    updatedAt: doc.updatedAt.toISOString(),
});

const toVersionEntry = (doc: LibraryVersionDoc) => ({
    version: doc.version,
    itemCount: doc.itemCount,
    checksum: doc.checksum,
    note: doc.note ?? null,
    publishedAt: doc.publishedAt.toISOString(),
    publishedBy: doc.publishedBy.toString(),
});

export class LibraryService {
    constructor(private readonly audit: AuditService = auditService) {}

    /** The screen: the draft, what is published, and whether the two differ. */
    public async snapshot(): Promise<{
        draft: {
            features: ReturnType<typeof toDraftView>[];
            checksum: string;
            hasUnpublishedChanges: boolean;
        };
        published: ReturnType<typeof toVersionEntry> | null;
        categories: string[];
    }> {
        const [draftRows, latest] = await Promise.all([
            LibraryFeatureModel.find().sort({ category: 1, subcategory: 1, name: 1 }).exec(),
            LibraryVersionModel.findOne().sort({ version: -1 }).exec(),
        ]);

        const features = draftRows.map(toDraftView);
        const checksum = checksumOf(draftRows.map(toPublishedShape));
        const categories = [...new Set(draftRows.map((row) => row.category))].sort();

        return {
            draft: {
                features,
                checksum,
                // Nothing published yet means everything is unpublished; otherwise compare checksums.
                hasUnpublishedChanges: latest === null ? true : latest.checksum !== checksum,
            },
            published: latest === null ? null : toVersionEntry(latest),
            categories,
        };
    }

    public async versions(query: LibraryVersionsQuery): Promise<{
        items: ReturnType<typeof toVersionEntry>[];
        meta: { limit: number; hasNext: boolean };
    }> {
        const rows = await LibraryVersionModel.find()
            .sort({ version: -1 })
            .limit(query.limit)
            .exec();
        return {
            items: rows.map(toVersionEntry),
            meta: { limit: query.limit, hasNext: rows.length === query.limit },
        };
    }

    /** One immutable version, exactly as it was published. */
    public async version(version: number): Promise<{
        version: number;
        itemCount: number;
        checksum: string;
        note: string | null;
        publishedAt: string;
        publishedBy: string;
        features: LibraryVersionFeature[];
    }> {
        const row = await LibraryVersionModel.findOne({ version }).exec();
        if (!row) throw new NotFoundError("That library version does not exist.");
        return { ...toVersionEntry(row), features: [...row.features] };
    }

    /**
     * The read the estimation engine (M9-T05) will use: the newest published version, or `null` when nothing has
     * ever been published. A draft with a hundred features is still `null` here — that is the point.
     */
    public async publishedFeatures(): Promise<{
        id: string;
        version: number;
        checksum: string;
        features: readonly LibraryVersionFeature[];
    } | null> {
        const row = await LibraryVersionModel.findOne().sort({ version: -1 }).exec();
        return row
            ? {
                  id: row._id.toString(),
                  version: row.version,
                  checksum: row.checksum,
                  features: row.features,
              }
            : null;
    }

    /**
     * Map free text onto the **published** library (M9-T07). Reads the published version only, so the answer can
     * always be tied to a version number, and writes one audit event with counts — never the text.
     */
    public async mapBrief(actorId: string, text: string) {
        const published = await this.publishedFeatures();
        if (!published) {
            throw new PreconditionFailedError(
                "No feature library version is published yet, so there is nothing to map onto.",
            );
        }
        const matches = mapBriefToFeatures(text, published.features);
        const strong = matches.filter((match) => match.strength === "strong").length;
        await this.audit.record({
            event: "library.mapped",
            actorId,
            targetType: "library",
            targetId: published.id,
            metadata: { libraryVersion: published.version, strong, weak: matches.length - strong },
        });
        return {
            libraryVersion: published.version,
            matches,
            strong,
            weak: matches.length - strong,
        };
    }

    public async createFeature(
        actorId: string,
        input: CreateLibraryFeatureInput,
    ): Promise<ReturnType<typeof toDraftView>> {
        const existing = await LibraryFeatureModel.findOne({ key: input.key }).exec();
        if (existing) {
            throw new ConflictError("A feature with that key already exists.", {
                errors: [
                    {
                        field: "key",
                        message: "That key is taken. Choose another, or edit the existing feature.",
                    },
                ],
            });
        }
        const created = await LibraryFeatureModel.create({
            ...input,
            specialization: input.specialization ?? null,
            mvp: input.mvp ?? false,
            aliases: input.aliases ?? [],
            version: 1,
            createdBy: new Types.ObjectId(actorId),
            updatedBy: new Types.ObjectId(actorId),
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        await this.audit.record({
            event: "library.feature_created",
            actorId,
            targetType: "library",
            targetId: created._id.toString(),
            metadata: { key: created.key, version: created.version },
        });
        return toDraftView(created);
    }

    /**
     * Edit one draft feature. The version is a compare-and-set, so two analysts editing the same row cannot
     * silently overwrite each other; the later save is a 409 with the current row to reload.
     */
    public async updateFeature(
        key: string,
        actorId: string,
        input: UpdateLibraryFeatureInput,
    ): Promise<ReturnType<typeof toDraftView>> {
        const current = await LibraryFeatureModel.findOne({ key }).exec();
        if (!current) throw new NotFoundError("That feature is not in the library.");

        const updated = await LibraryFeatureModel.findOneAndUpdate(
            { key, version: input.version },
            {
                $set: {
                    ...(input.name !== undefined && { name: input.name }),
                    ...(input.category !== undefined && { category: input.category }),
                    ...(input.subcategory !== undefined && { subcategory: input.subcategory }),
                    ...(input.specialization !== undefined && {
                        specialization: input.specialization,
                    }),
                    ...(input.hours !== undefined && { hours: input.hours }),
                    ...(input.mvp !== undefined && { mvp: input.mvp }),
                    ...(input.aliases !== undefined && { aliases: input.aliases }),
                    updatedBy: new Types.ObjectId(actorId),
                    updatedAt: new Date(),
                },
                $inc: { version: 1 },
            },
            { returnDocument: "after" },
        ).exec();

        if (!updated) {
            throw new ConflictError(
                "Someone else changed this feature. Reload to get the latest version.",
                {
                    errors: [
                        {
                            field: "version",
                            message: `The current version is ${current.version}.`,
                        },
                    ],
                },
            );
        }

        await this.audit.record({
            event: "library.feature_updated",
            actorId,
            targetType: "library",
            targetId: updated._id.toString(),
            metadata: { key, version: updated.version, fromVersion: input.version },
        });
        return toDraftView(updated);
    }

    public async removeFeature(
        key: string,
        actorId: string,
        version: number,
    ): Promise<{ key: string }> {
        const deleted = await LibraryFeatureModel.findOneAndDelete({ key, version }).exec();
        if (!deleted) {
            const exists = await LibraryFeatureModel.exists({ key });
            if (!exists) throw new NotFoundError("That feature is not in the library.");
            throw new ConflictError(
                "Someone else changed this feature. Reload to get the latest version.",
            );
        }
        await this.audit.record({
            event: "library.feature_removed",
            actorId,
            targetType: "library",
            targetId: deleted._id.toString(),
            metadata: { key },
        });
        return { key };
    }

    /**
     * Publish the draft as the next immutable version.
     *
     * The version number is claimed by the unique index rather than by a read-then-write, so two analysts
     * publishing at the same moment cannot both become version 7; the loser gets a conflict and the screen
     * reloads. Publishing an empty draft is refused: a version with no features would let the engine price
     * everything at zero and look successful.
     */
    public async publish(
        actorId: string,
        input: PublishLibraryInput,
    ): Promise<ReturnType<typeof toVersionEntry>> {
        const draftRows = await LibraryFeatureModel.find().exec();
        if (draftRows.length === 0) {
            throw new ValidationError([
                { field: "draft", message: "Add at least one feature before publishing." },
            ]);
        }

        const features = draftRows.map(toPublishedShape);
        const checksum = checksumOf(features);
        const latest = await LibraryVersionModel.findOne().sort({ version: -1 }).exec();
        const version = (latest?.version ?? 0) + 1;

        let created: LibraryVersionDoc;
        try {
            created = await LibraryVersionModel.create({
                version,
                features,
                itemCount: features.length,
                checksum,
                note: input.note ?? null,
                publishedBy: new Types.ObjectId(actorId),
                publishedAt: new Date(),
            });
        } catch (error) {
            // The unique index on `version` is the real guard against a double publish.
            if ((error as { code?: number }).code === 11000) {
                throw new ConflictError(
                    "Someone else published at the same moment. Reload to see the new version.",
                );
            }
            throw error;
        }

        await this.audit.record({
            event: "library.published",
            actorId,
            targetType: "library",
            targetId: created._id.toString(),
            metadata: {
                version: created.version,
                itemCount: created.itemCount,
                checksum: created.checksum,
            },
        });
        return toVersionEntry(created);
    }
}

export const libraryService = new LibraryService();
