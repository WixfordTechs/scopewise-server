#!/usr/bin/env tsx
/**
 * Sets a DEMO consent wording for Quick Estimate lead capture so the flow can be used in development.
 *
 *   pnpm seed:consent-demo
 *
 * The wording is a placeholder written for demonstration, NOT reviewed legal text (N-ADM-05 C-11, X-POL-01).
 * Legal must replace it in Settings before production. Refuses to run in production and never overwrites an
 * existing wording.
 */
const demo_en =
    "I agree that ScopeWise may contact me by email about my project estimate and related services. I can withdraw this consent at any time by asking ScopeWise to stop contacting me, and my details are handled as described in the Privacy Policy.";
const demo_bn =
    "আমি সম্মত যে ScopeWise আমার প্রজেক্ট এস্টিমেট এবং সংশ্লিষ্ট সেবা নিয়ে ইমেইলে আমার সাথে যোগাযোগ করতে পারে। আমি যেকোনো সময় যোগাযোগ বন্ধ করতে বলে এই সম্মতি প্রত্যাহার করতে পারি, এবং আমার তথ্য গোপনীয়তা নীতিতে বর্ণিত নিয়মে ব্যবহৃত হবে।";

const main = async (): Promise<number> => {
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { env } = await import("@config/env.js");
    const { ConsentTextModel } = await import("@modules/crm/models/consent-text.model.js");

    if (env.isProduction) {
        console.error("Refusing to set demo consent wording in production.");
        return 1;
    }
    try {
        await connectDb();
        const existing = await ConsentTextModel.findOne({ singleton: "consent" }).exec();
        if (existing) {
            console.log(
                `Consent wording already set (version ${existing.version}); left unchanged.`,
            );
            return 0;
        }
        await ConsentTextModel.create({
            singleton: "consent",
            en: demo_en,
            bn: demo_bn,
            version: 1,
            updatedAt: new Date(),
        });
        console.log(
            "Demo consent wording saved as version 1. It is NOT legal text: replace it in Settings before production.",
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
