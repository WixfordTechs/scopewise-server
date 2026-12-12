#!/usr/bin/env tsx
/**
 * Creates the four development staff accounts.
 *
 *   pnpm seed:staff
 *
 * Refuses to run in production, without SEED_STAFF_PASSWORD, or when any staff
 * already exist. Never overwrites.
 */
const main = async (): Promise<number> => {
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { env } = await import("@config/env.js");
    const { staffRepository } =
        await import("@modules/staff-auth/repositories/staff.repository.js");
    const { SeedRefusedError, assertSeedAllowed, seedStaff } =
        await import("@modules/staff-auth/seed/staff-seed.js");

    try {
        assertSeedAllowed({ isProduction: env.isProduction, password: env.SEED_STAFF_PASSWORD });
        await connectDb();
        const emails = await seedStaff({
            isProduction: env.isProduction,
            password: env.SEED_STAFF_PASSWORD,
            staff: staffRepository,
        });
        console.log(`Seeded ${emails.length} staff accounts:\n  ${emails.join("\n  ")}`);
        return 0;
    } catch (err) {
        if (err instanceof SeedRefusedError) {
            console.error(err.message);
            return 1;
        }
        console.error(err);
        return 1;
    } finally {
        await disconnectDb().catch(() => undefined);
    }
};

process.exit(await main());
