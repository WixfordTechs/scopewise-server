#!/usr/bin/env tsx
/**
 * Schedules DEMO fee versions so a release can be priced in development (P8 F-03, N-FIN-06).
 *
 *   pnpm seed:fees-demo
 *
 * The values are the prototype's placeholders converted to BDT minor units, NOT the owner's fees (X-FIN-02).
 * Refuses to run in production and never touches a category that already has a version.
 */
const demo = [
    { category: "transaction", kind: "percent", value: 100, unit: "of each released milestone" },
    { category: "subscription", kind: "fixed", value: 120_000, unit: "per month" },
    { category: "sponsorship", kind: "fixed", value: 240_000, unit: "per month" },
    { category: "introduction", kind: "fixed", value: 60_000, unit: "per introduction" },
] as const;

const main = async (): Promise<number> => {
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { env } = await import("@config/env.js");
    const { FeeVersionModel } = await import("@modules/money/models/fee-version.model.js");
    if (env.isProduction) {
        console.error("Refusing to seed demo fees in production.");
        return 1;
    }
    try {
        await connectDb();
        for (const row of demo) {
            if (await FeeVersionModel.exists({ category: row.category })) {
                console.log(`${row.category}: already has a version; left unchanged.`);
                continue;
            }
            await FeeVersionModel.create({
                ...row,
                version: 1,
                effectiveFrom: new Date(),
                tax: "Exclusive · VAT where required",
                region: "All countries",
                keepExisting: true,
            });
            console.log(`${row.category}: demo version 1 scheduled.`);
        }
        return 0;
    } finally {
        await disconnectDb();
    }
};

process.exit(await main());
