#!/usr/bin/env tsx
/**
 * Converts legacy public (`upload`) project files to Cloudinary `private` (X-FILE-02 follow-up).
 *
 *   pnpm media:privatize              dry run: lists what would be converted, changes nothing
 *   pnpm media:privatize --apply      converts each asset in Cloudinary and updates the rows
 *   pnpm media:privatize --limit=100  caps one pass (rerun for the next batch; already-converted rows drop out)
 *
 * Safe to rerun after a partial failure: an asset already private in Cloudinary is recorded and the rows are
 * updated. Quarantined and deleted rows are never touched. No file bytes are printed or logged.
 */
const main = async (): Promise<number> => {
    const apply = process.argv.includes("--apply");
    const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
    const limit = limitArg ? Number(limitArg.slice("--limit=".length)) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        console.error("--limit must be a positive whole number.");
        return 1;
    }
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { mediaStorage } = await import("@shared/media/cloudinary.storage.js");
    const { LegacyPublicFileMigration } =
        await import("@modules/media/services/legacy-public-migration.js");

    if (apply && !mediaStorage.isConfigured()) {
        console.error("Media storage is not configured on this server; cannot apply.");
        return 1;
    }
    try {
        const migration = new LegacyPublicFileMigration(mediaStorage);
        if (!apply) {
            await connectDb();
            const result = await migration.run({ apply: false, ...(limit ? { limit } : {}) });
            console.log(
                `Dry run: ${result.scanned} legacy public file(s) would be converted to private. Nothing was changed.`,
            );
            for (const item of result.candidates.slice(0, 20)) {
                console.log(`  ${item.publicId} (${item.resourceType})`);
            }
            if (result.candidates.length > 20) {
                console.log(`  … and ${result.candidates.length - 20} more`);
            }
            if (result.limitReached) {
                console.log(
                    "More rows matched than this pass inspected; rerun with a larger --limit.",
                );
            }
            console.log("Run with --apply to convert them.");
            return 0;
        }

        await connectDb();
        const result = await migration.run({ apply: true, ...(limit ? { limit } : {}) });
        console.log(
            `Scanned ${result.scanned} legacy public file(s): ${result.converted} converted, ` +
                `${result.alreadyPrivate} already private, ${result.failed} failed.`,
        );
        for (const failure of result.failures) {
            console.error(`  failed ${failure.publicId}: ${failure.reason}`);
        }
        if (result.limitReached) {
            console.log(
                "More rows matched than this pass inspected; run again for the next batch.",
            );
        }
        return result.failed > 0 ? 1 : 0;
    } catch (err) {
        console.error(err);
        return 1;
    } finally {
        await disconnectDb().catch(() => undefined);
    }
};

process.exit(await main());
