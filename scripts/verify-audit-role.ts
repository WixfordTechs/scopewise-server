#!/usr/bin/env tsx
/**
 * Proves the application's database user cannot change or delete audit events (AUDIT-07).
 *
 *   pnpm audit:verify-role      (uses MONGODB_URI, the same user the app runs as)
 *
 * Every probe targets a random id, so nothing is ever changed: a restricted user is refused,
 * an unrestricted one would match no document. Exits 1 if any write is allowed.
 */
const main = async (): Promise<number> => {
    const { default: mongoose } = await import("mongoose");
    const { audit_collection } = await import("@shared/database/db-roles.js");
    const { connectDb, disconnectDb } = await import("@config/db.js");

    try {
        await connectDb();
        const collection = mongoose.connection.collection(audit_collection);
        const id = new mongoose.Types.ObjectId();
        const probes: Array<[string, () => Promise<unknown>]> = [
            ["update", () => collection.updateOne({ _id: id }, { $set: { probe: 1 } })],
            ["replace", () => collection.replaceOne({ _id: id }, { probe: 1 })],
            ["delete one", () => collection.deleteOne({ _id: id })],
            ["delete many", () => collection.deleteMany({ _id: id })],
        ];

        let failures = 0;
        await collection.findOne({}, { projection: { _id: 1 } });
        console.log("ok       read audit events");
        for (const [label, run] of probes) {
            try {
                await run();
                console.log(`ALLOWED  ${label} (this user can modify audit events)`);
                failures += 1;
            } catch (err) {
                const code = (err as { code?: number }).code;
                if (code === 13) {
                    console.log(`refused  ${label}`);
                } else {
                    console.log(`error    ${label}: ${(err as Error).message}`);
                    failures += 1;
                }
            }
        }
        if (failures > 0) console.error("The application user is NOT restricted on audit_events.");
        return failures > 0 ? 1 : 0;
    } catch (err) {
        console.error(err instanceof Error ? err.message : err);
        return 1;
    } finally {
        await disconnectDb().catch(() => undefined);
    }
};

process.exit(await main());
