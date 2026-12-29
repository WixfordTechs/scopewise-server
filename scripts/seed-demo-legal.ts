#!/usr/bin/env tsx
/**
 * Publishes DEMO legal pages (privacy, terms, ranking, fees, NDA) so every flow that reads them can be tested in development.
 *
 *   pnpm seed:legal-demo
 *
 * The wording is written for demonstration, NOT reviewed legal text (X-POL-01, N-LEG-01). The owner or the legal adviser
 * replaces it in admin Settings before production. Refuses to run in production, needs one admin staff account
 * (`pnpm seed:staff`), and never touches a page that already has a published version.
 */
import {
    demo_bdt,
    demo_fee_percent,
    demo_fee_versions,
    demo_invoice,
} from "@modules/money/demo-finance.constants.js";

const mark_en = "DEMO CONTENT — replace before launch.";
const mark_bn = "ডেমো কনটেন্ট — চালুর আগে বদলাতে হবে।";

const fee_percent = demo_fee_percent(demo_fee_versions.transaction.value);
const subscription = demo_bdt(demo_fee_versions.subscription.value);
const sponsorship = demo_bdt(demo_fee_versions.sponsorship.value);
const introduction = demo_bdt(demo_fee_versions.introduction.value);

const pages = {
    privacy: {
        en: `${mark_en}\n\n1. What we collect\nWe collect the details you give us (name, email, company, project brief) and basic technical data (device, IP address) to run your account and keep it secure.\n\n2. How we use it\nTo provide estimates, match projects with verified agencies, send service emails, prevent abuse and meet legal duties. We do not sell personal data.\n\n3. Who sees it\nAgencies see a project only in the way you choose to publish it. Contact details stay hidden until you approve a connection.\n\n4. Your choices\nYou can export your data, change your details or delete your account from Account settings. Deletion starts a 14-day grace period.\n\n5. Contact\nWrite to privacy@scopewise.example for any request.`,
        bn: `${mark_bn}\n\n১. আমরা কী সংগ্রহ করি\nআপনার অ্যাকাউন্ট চালাতে ও নিরাপদ রাখতে আপনার দেওয়া তথ্য (নাম, ইমেইল, কোম্পানি, প্রজেক্ট ব্রিফ) এবং প্রাথমিক প্রযুক্তিগত তথ্য (ডিভাইস, আইপি) সংগ্রহ করি।\n\n২. কীভাবে ব্যবহার করি\nএস্টিমেট দিতে, যাচাইকৃত এজেন্সির সাথে প্রজেক্ট মেলাতে, সার্ভিস ইমেইল পাঠাতে, অপব্যবহার ঠেকাতে এবং আইনি দায়িত্ব পালনে। আমরা ব্যক্তিগত তথ্য বিক্রি করি না।\n\n৩. কে দেখতে পায়\nআপনি যেভাবে প্রকাশ করবেন, এজেন্সি প্রজেক্ট শুধু সেভাবেই দেখে। আপনি সংযোগ অনুমোদন না করা পর্যন্ত যোগাযোগের তথ্য লুকানো থাকে।\n\n৪. আপনার পছন্দ\nঅ্যাকাউন্ট সেটিংস থেকে তথ্য এক্সপোর্ট, পরিবর্তন বা অ্যাকাউন্ট মুছতে পারবেন। মোছার অনুরোধে ১৪ দিনের অপেক্ষার সময় থাকে।\n\n৫. যোগাযোগ\nযেকোনো অনুরোধের জন্য privacy@scopewise.example এ লিখুন।`,
    },
    terms: {
        en: `${mark_en}\n\n1. The service\nScopeWise helps clients scope software projects and connect with verified agencies. ScopeWise is not a party to the contract between a client and an agency unless a written agreement says so.\n\n2. Accounts\nYou must give true information, keep your password safe and be allowed to act for the company you register.\n\n3. Estimates\nAn estimate is a guide based on the scope you confirm. It is valid for 30 days and may change if the scope changes.\n\n4. Conduct\nDo not share contact details before a connection is approved, post false information, or try to avoid platform fees.\n\n5. Disputes\nIf a milestone is disputed, ScopeWise staff review the evidence from both sides and decide in writing.\n\n6. Changes\nWe may update these terms. Material changes are announced in the app before they apply.`,
        bn: `${mark_bn}\n\n১. সেবা\nScopeWise ক্লায়েন্টদের সফটওয়্যার প্রজেক্টের পরিধি ঠিক করতে এবং যাচাইকৃত এজেন্সির সাথে যুক্ত হতে সাহায্য করে। লিখিত চুক্তিতে না থাকলে ক্লায়েন্ট ও এজেন্সির চুক্তিতে ScopeWise পক্ষ নয়।\n\n২. অ্যাকাউন্ট\nআপনাকে সত্য তথ্য দিতে হবে, পাসওয়ার্ড সুরক্ষিত রাখতে হবে এবং যে কোম্পানির নামে নিবন্ধন করছেন তার পক্ষে কাজ করার অনুমতি থাকতে হবে।\n\n৩. এস্টিমেট\nএস্টিমেট আপনার নিশ্চিত করা পরিধির উপর ভিত্তি করা একটি নির্দেশনা। এটি ৩০ দিন বৈধ এবং পরিধি বদলালে পরিবর্তন হতে পারে।\n\n৪. আচরণ\nসংযোগ অনুমোদনের আগে যোগাযোগের তথ্য শেয়ার, মিথ্যা তথ্য প্রকাশ বা প্ল্যাটফর্ম ফি এড়ানোর চেষ্টা করবেন না।\n\n৫. বিরোধ\nকোনো মাইলস্টোন নিয়ে বিরোধ হলে ScopeWise স্টাফ দুই পক্ষের প্রমাণ দেখে লিখিতভাবে সিদ্ধান্ত দেয়।\n\n৬. পরিবর্তন\nআমরা শর্ত হালনাগাদ করতে পারি। বড় পরিবর্তন কার্যকর হওয়ার আগে অ্যাপে জানানো হবে।`,
    },
    ranking: {
        en: `${mark_en}\n\nHow ranking works\nEach agency gets a fit score from 0 to 100 for a project. It is calculated from six things: skills match, similar past work, budget fit, timeline fit, review quality and response speed. The same rules apply to every agency.\n\nPaid placement never changes the fit score. A sponsored agency is labelled "Sponsored" and may appear in a marked position, but its score is calculated the same way as everyone else's.\n\nAgencies with a score under 60 for a project are not listed for it.`,
        bn: `${mark_bn}\n\nর‍্যাঙ্কিং কীভাবে কাজ করে\nপ্রতিটি প্রজেক্টের জন্য এজেন্সি ০ থেকে ১০০ ফিট স্কোর পায়। হিসাব হয় ছয়টি বিষয়ে: দক্ষতার মিল, অনুরূপ কাজ, বাজেট মিল, সময়সীমা মিল, রিভিউয়ের মান ও সাড়ার গতি। সব এজেন্সির জন্য নিয়ম একই।\n\nপেইড প্লেসমেন্ট কখনো ফিট স্কোর বদলায় না। স্পনসরড এজেন্সিকে "Sponsored" লেবেল দেওয়া হয় এবং চিহ্নিত অবস্থানে দেখা যেতে পারে, কিন্তু স্কোর অন্যদের মতোই হিসাব হয়।\n\nকোনো প্রজেক্টে ৬০-এর নিচে স্কোর পেলে এজেন্সি সেই প্রজেক্টে তালিকাভুক্ত হয় না।`,
    },
    fees: {
        en: `${mark_en}\n\nFee rules (DEMO values — not approved commercial terms)\n- Posting a project and receiving bids is free for clients.\n- ScopeWise takes a platform fee of ${fee_percent} of each milestone when it is released to the agency.\n- Agencies pay ${subscription} per month for the subscription and may buy sponsorship for ${sponsorship} per campaign.\n- An introduction fee of ${introduction} applies once, when a client approves a connection with an agency.\n- No fee applies to money refunded to a client.\n- All amounts are in Bangladeshi taka (BDT). Fees in force when you fund a milestone are the fees that apply to it.\n- DEMO invoices use issuer ${demo_invoice.issuer}, BIN ${demo_invoice.bin}, ${demo_invoice.vatLabel} and are kept for ${demo_invoice.retentionYears} years until the accountant and lawyer supply the real values.\n\nThe current figures are shown in the fee table in the app. These demo figures are not final.`,
        bn: `${mark_bn}\n\nফি-র নিয়ম (ডেমো অঙ্ক — অনুমোদিত বাণিজ্যিক শর্ত নয়)\n- প্রজেক্ট পোস্ট করা ও বিড পাওয়া ক্লায়েন্টদের জন্য বিনামূল্যে।\n- এজেন্সিকে মাইলস্টোনের টাকা ছাড়ার সময় ScopeWise প্রতিটি মাইলস্টোনের ${fee_percent} প্ল্যাটফর্ম ফি নেয়।\n- এজেন্সি মাসিক সাবস্ক্রিপশনের জন্য ${subscription} দেয় এবং দৃশ্যমানতার জন্য স্পনসরশিপ ${sponsorship} (প্রতি ক্যাম্পেইন) কিনতে পারে।\n- ক্লায়েন্ট কোনো এজেন্সির সাথে সংযোগ অনুমোদন করলে একবার ${introduction} পরিচয় ফি প্রযোজ্য।\n- ক্লায়েন্টকে ফেরত দেওয়া অর্থের উপর কোনো ফি প্রযোজ্য নয়।\n- সব অঙ্ক বাংলাদেশি টাকায় (BDT)। মাইলস্টোনে অর্থ জমা দেওয়ার সময় যে ফি চালু থাকে সেটিই তার জন্য প্রযোজ্য।\n- ডেমো ইনভয়েসে ইস্যুয়ার ${demo_invoice.issuer}, BIN ${demo_invoice.bin}, ${demo_invoice.vatLabel} এবং ${demo_invoice.retentionYears} বছর সংরক্ষণ দেখানো হয় — অ্যাকাউন্ট্যান্ট ও আইনজীবী আসল মান দেওয়ার আগ পর্যন্ত।\n\nবর্তমান অঙ্ক অ্যাপের ফি-টেবিলে দেখানো আছে। এই ডেমো অঙ্ক চূড়ান্ত নয়।`,
    },
    nda: {
        en: `${mark_en}\n\nMutual Non-Disclosure Agreement\n\nThis agreement is between the client who published the project and the agency that asks to see its full documents (together, "the parties").\n\n1. Confidential information means the project brief, scope documents, designs, data, business plans and any material marked or reasonably understood to be private.\n2. Each party will use the other's confidential information only to assess and deliver this project, and will not share it with anyone who does not need it for that purpose.\n3. These duties do not cover information that is already public, was known before, or is received lawfully from someone else.\n4. The duties last for 2 years from the date of acceptance and survive the end of any project.\n5. On request, a party will delete or return the other's confidential information.\n6. Acceptance is recorded with your name, time and the version of this text.`,
        bn: `${mark_bn}\n\nপারস্পরিক গোপনীয়তা চুক্তি (NDA)\n\nএই চুক্তি প্রজেক্ট প্রকাশকারী ক্লায়েন্ট এবং পূর্ণ নথি দেখতে চাওয়া এজেন্সির মধ্যে (একসাথে "পক্ষদ্বয়")।\n\n১. গোপনীয় তথ্য বলতে প্রজেক্ট ব্রিফ, স্কোপ নথি, ডিজাইন, ডেটা, ব্যবসায়িক পরিকল্পনা এবং গোপনীয় হিসেবে চিহ্নিত বা যুক্তিসঙ্গতভাবে গোপনীয় বোঝা যায় এমন সব উপাদান।\n২. প্রতিটি পক্ষ অন্যের গোপনীয় তথ্য শুধু এই প্রজেক্ট মূল্যায়ন ও বাস্তবায়নে ব্যবহার করবে এবং এই উদ্দেশ্যে যার প্রয়োজন নেই তার সাথে শেয়ার করবে না।\n৩. যে তথ্য আগে থেকেই প্রকাশ্য, আগে জানা, বা বৈধভাবে অন্যের কাছ থেকে পাওয়া, তার ক্ষেত্রে এই দায় প্রযোজ্য নয়।\n৪. গ্রহণের তারিখ থেকে ২ বছর এই দায় থাকবে এবং প্রজেক্ট শেষ হলেও বহাল থাকবে।\n৫. অনুরোধ করলে পক্ষ অন্যের গোপনীয় তথ্য মুছে দেবে বা ফেরত দেবে।\n৬. গ্রহণ আপনার নাম, সময় ও এই লেখার সংস্করণসহ রেকর্ড হয়।`,
    },
} as const;

const main = async (): Promise<number> => {
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { env } = await import("@config/env.js");
    const { StaffModel } = await import("@modules/staff-auth/models/staff.model.js");
    const { LegalPageModel } = await import("@modules/settings/models/legal-page.model.js");

    if (env.isProduction) {
        console.error("Refusing to publish demo legal pages in production.");
        return 1;
    }
    try {
        await connectDb();
        const admin = await StaffModel.findOne({ role: "admin" }).select("_id").lean().exec();
        if (!admin) {
            console.error("No admin staff account exists. Run `pnpm seed:staff` first.");
            return 1;
        }
        const keys = Object.keys(pages) as (keyof typeof pages)[];
        for (const page of keys) {
            const text = pages[page];
            const existing = await LegalPageModel.findOne({ page }).exec();
            if (existing && existing.publishedVersion > 0) {
                console.log(
                    `${page}: already published (v${existing.publishedVersion}); left unchanged.`,
                );
                continue;
            }
            await LegalPageModel.updateOne(
                { page },
                {
                    $set: { draft: null, publishedVersion: 1 },
                    $setOnInsert: { draftRevision: 0 },
                    $push: {
                        history: {
                            version: 1,
                            en: text.en,
                            bn: text.bn,
                            publishedAt: new Date(),
                            publishedBy: admin._id,
                            note: "Demo content seeded for development",
                        },
                    },
                },
                { upsert: true },
            ).exec();
            console.log(`${page}: demo text published as v1.`);
        }
        console.log(
            "Demo legal pages are NOT legal text: replace them in Settings before production.",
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
