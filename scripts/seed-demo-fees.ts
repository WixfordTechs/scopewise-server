#!/usr/bin/env tsx
/**
 * Schedules DEMO fee versions so a release can be priced in development (P8 F-03, N-FIN-06, N-DEF-02).
 *
 *   pnpm seed:fees-demo
 *
 * The values are the canonical DEMO placeholders (`demo_fee_versions`, N-DEF-02): transaction 5%,
 * subscription ৳1,000/month, sponsorship ৳5,000/campaign and introduction ৳2,000. They are NOT the
 * owner's or accountant's approved fees (X-FIN-02). Refuses to run in production and never touches a
 * category that already has a version.
 */
import { fee_units, revenue_streams } from "@modules/money/money.constants.js";
import { demo_fee_versions } from "@modules/money/demo-finance.constants.js";

const demo = revenue_streams.map((category) => ({
    category,
    ...demo_fee_versions[category],
    unit: fee_units[category],
}));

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
