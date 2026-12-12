#!/usr/bin/env tsx
/**
 * Production indexes are not built by the app (autoIndex is off), so this is a deploy step.
 *
 *   pnpm indexes:check   reports what is missing; exits 1 if anything is
 *   pnpm indexes:sync    creates missing collections and indexes (never drops)
 *
 * Needs a database user allowed to create collections and indexes (see
 * docs/mongodb-production-setup.md), not the application's own user.
 */
const main = async (): Promise<number> => {
    const apply = process.argv.includes("--apply");
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { applyIndexes, checkIndexes, hasGaps } = await import("@shared/database/indexes.js");

    try {
        await connectDb();
        const reports = apply ? await applyIndexes() : await checkIndexes();
        for (const report of reports) {
            const notes = [
                report.collectionMissing ? "collection missing" : null,
                report.missing.length > 0 ? `missing: ${report.missing.join(", ")}` : null,
                report.extra.length > 0 ? `not in schema (kept): ${report.extra.join(", ")}` : null,
            ].filter(Boolean);
            console.log(
                `${report.collection.padEnd(28)} ${notes.length > 0 ? notes.join("; ") : "ok"}`,
            );
        }
        if (hasGaps(reports)) {
            console.error(apply ? "Some indexes are still missing." : "Run pnpm indexes:sync.");
            return 1;
        }
        return 0;
    } catch (err) {
        console.error(err);
        return 1;
    } finally {
        await disconnectDb().catch(() => undefined);
    }
};

process.exit(await main());
