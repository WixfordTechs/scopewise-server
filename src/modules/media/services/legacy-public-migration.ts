import type { QueryFilter } from "mongoose";
import { withTransaction } from "@shared/database/transaction.js";
import { mediaStorage } from "@shared/media/cloudinary.storage.js";
import { AttachmentModel, type AttachmentDoc } from "@modules/media/models/attachment.model.js";
import { MediaModel } from "@modules/media/models/media.model.js";

/**
 * Converts legacy public project files to `private` (X-FILE-02 follow-up).
 *
 * Rows written before private delivery have `deliveryType: "upload"` (or no delivery type stored at all), so their
 * Cloudinary asset has an open address even though the API already mints signed links. This pass moves each asset to
 * Cloudinary's `private` type without changing its public id and updates the attachment and media rows.
 *
 * It is safe to rerun: an asset already private is reported as `already_private`, and the row update is idempotent.
 * Quarantined rows hold no bytes and deleted rows are being destroyed anyway, so both are left alone.
 */
export type LegacyConversionOutcome = "converted" | "already_private";

export interface LegacyMigrationStorage {
    makePrivate(input: {
        publicId: string;
        resourceType: string;
    }): Promise<LegacyConversionOutcome>;
}

export interface LegacyMigrationItem {
    readonly id: string;
    readonly publicId: string;
    readonly resourceType: string;
    readonly filename: string;
}

export interface LegacyMigrationResult {
    readonly dryRun: boolean;
    readonly scanned: number;
    readonly converted: number;
    readonly alreadyPrivate: number;
    readonly failed: number;
    readonly candidates: readonly LegacyMigrationItem[];
    readonly failures: readonly { readonly publicId: string; readonly reason: string }[];
    readonly limitReached: boolean;
}

export const legacy_migration_default_limit = 500;

const legacyFilter: QueryFilter<AttachmentDoc> = {
    deletedAt: null,
    scan: { $ne: "quarantined" },
    publicId: { $ne: null },
    $or: [{ deliveryType: "upload" }, { deliveryType: { $exists: false } }, { deliveryType: null }],
};

export class LegacyPublicFileMigration {
    constructor(private readonly storage: LegacyMigrationStorage = mediaStorage) {}

    public async run(
        options: { apply?: boolean; limit?: number } = {},
    ): Promise<LegacyMigrationResult> {
        const apply = options.apply === true;
        const limit = options.limit ?? legacy_migration_default_limit;
        const rows = await AttachmentModel.find(legacyFilter)
            .sort({ createdAt: 1, _id: 1 })
            .limit(limit + 1)
            .lean()
            .exec();
        const limitReached = rows.length > limit;
        const page = rows.slice(0, limit);
        const candidates: LegacyMigrationItem[] = page.map((row) => ({
            id: row._id.toString(),
            publicId: row.publicId ?? "",
            resourceType: row.storageType ?? "raw",
            filename: row.filename,
        }));
        if (!apply) {
            return {
                dryRun: true,
                scanned: candidates.length,
                converted: 0,
                alreadyPrivate: 0,
                failed: 0,
                candidates,
                failures: [],
                limitReached,
            };
        }

        let converted = 0;
        let alreadyPrivate = 0;
        const failures: { publicId: string; reason: string }[] = [];
        for (const item of candidates) {
            try {
                const outcome = await this.storage.makePrivate({
                    publicId: item.publicId,
                    resourceType: item.resourceType,
                });
                await withTransaction(async (session) => {
                    await AttachmentModel.updateOne(
                        { _id: item.id, deletedAt: null },
                        { $set: { deliveryType: "private" } },
                        { session },
                    ).exec();
                    await MediaModel.updateMany(
                        { publicId: item.publicId },
                        { $set: { deliveryType: "private" } },
                        { session },
                    ).exec();
                });
                if (outcome === "converted") converted += 1;
                else alreadyPrivate += 1;
            } catch (error) {
                failures.push({
                    publicId: item.publicId,
                    reason: error instanceof Error ? error.message : String(error),
                });
            }
        }
        return {
            dryRun: false,
            scanned: candidates.length,
            converted,
            alreadyPrivate,
            failed: failures.length,
            candidates,
            failures,
            limitReached,
        };
    }
}

export const legacyPublicFileMigration = new LegacyPublicFileMigration();
