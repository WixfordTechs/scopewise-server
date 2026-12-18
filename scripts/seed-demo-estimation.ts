#!/usr/bin/env tsx
/**
 * Publishes a DEMO feature library and a DEMO platform rate card so Quick Estimate and the review queue can
 * produce priced estimates in development.
 *
 *   pnpm seed:estimation-demo
 *
 * Hours are the prototype's, capped at the library's 200-hour ceiling (RQ-19). Rates are placeholders in BDT
 * minor units, NOT an approved rate card (X-FIN-04, N-RATE-01). The owner replaces both in admin before
 * production. Goes through the real services, so audit events and checksums are the normal ones. Refuses to run
 * in production, needs one admin staff account (`pnpm seed:staff`), and never touches a library or rate card
 * that already has a published version.
 */
const demo_features = [
    ["base", "Accounts, admin panel & setup", "Platform", "Foundation", [60, 90, 140], true],
    ["market", "Listings, search & orders", "Platform", "Marketplace", [120, 170, 200], false],
    ["saas", "Workspaces, dashboard & reports", "Platform", "SaaS", [110, 160, 200], false],
    ["booking", "Calendar, slots & reminders", "Platform", "Booking", [100, 145, 200], false],
    ["custom", "Custom core module", "Platform", "Custom", [120, 190, 200], false],
    ["seller", "Seller dashboard", "Marketplace", "Sellers", [50, 75, 120], false],
    ["team", "Team roles & invites", "Accounts", "Teams", [35, 55, 90], false],
    ["staff", "Staff schedule management", "Booking", "Staff", [35, 55, 90], false],
    ["mobile", "iOS & Android apps", "Mobile", "Apps", [140, 200, 200], false],
    ["pay", "Online payments", "Payments", "Checkout", [30, 45, 80], false],
    ["integKnown", "Third-party integration", "Integrations", "Known API", [25, 40, 70], false],
    [
        "integUnknown",
        "Integration, API unknown",
        "Integrations",
        "Unknown API",
        [40, 75, 150],
        false,
    ],
    ["social", "Google / Apple sign-in", "Accounts", "Social sign-in", [12, 18, 30], false],
] as const;

/** BDT per hour, in minor units (poisha). */
const demo_rates = { ux: 120_000, fe: 140_000, be: 150_000, mob: 160_000, qa: 90_000 };

const main = async (): Promise<number> => {
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { env } = await import("@config/env.js");
    const { StaffModel } = await import("@modules/staff-auth/models/staff.model.js");
    const { libraryService } = await import("@modules/library/services/library.service.js");
    const { rateCardService } = await import("@modules/rates/services/rate-card.service.js");
    const { LibraryVersionModel } =
        await import("@modules/library/models/library-version.model.js");
    const { RateCardVersionModel } =
        await import("@modules/rates/models/rate-card-version.model.js");

    if (env.isProduction) {
        console.error("Refusing to seed the demo library and rate card in production.");
        return 1;
    }
    try {
        await connectDb();
        const admin = await StaffModel.findOne({ role: "admin" }).select("_id").lean().exec();
        if (!admin) {
            console.error("No admin staff account exists. Run `pnpm seed:staff` first.");
            return 1;
        }
        const actor = admin._id.toString();
        const note = "DEMO CONTENT — replace before launch";

        if (await LibraryVersionModel.exists({})) {
            console.log("Feature library already has a published version; left unchanged.");
        } else {
            for (const [key, name, category, subcategory, hours, mvp] of demo_features) {
                await libraryService
                    .createFeature(actor, {
                        key,
                        name,
                        category,
                        subcategory,
                        hours: {
                            optimistic: hours[0],
                            mostLikely: hours[1],
                            pessimistic: hours[2],
                        },
                        mvp,
                    } as Parameters<typeof libraryService.createFeature>[1])
                    .catch((error: unknown) => {
                        if ((error as { httpStatus?: number }).httpStatus !== 409) throw error;
                    });
            }
            const published = await libraryService.publish(actor, { note });
            console.log(`Demo library published as version ${published.version}.`);
        }

        if (await RateCardVersionModel.exists({})) {
            console.log("Rate card already has a published version; left unchanged.");
        } else {
            await rateCardService.save(actor, { version: 0, rates: demo_rates, pmShareBps: 1500 });
            const published = await rateCardService.publish(actor, { note });
            console.log(`Demo rate card published as version ${published.version}.`);
        }
        console.log(
            "Demo library and rates are NOT approved values: replace them in admin before production.",
        );
        return 0;
    } catch (err) {
        console.error(err);
        return 1;
    } finally {
        await disconnectDb().catch(() => undefined);
    }
};

process.exit(await main());
