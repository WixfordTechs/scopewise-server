#!/usr/bin/env tsx
/**
 * DEMO customer journey, so the Plan and Consultations screens are populated for a client demo.
 *
 *   SEED_DEMO_CONFIRM=yes pnpm seed:demo-journey
 *
 * Adds, for the demo client the marketplace seed created:
 * - one brief answered, its Scope Pack confirmed and its estimate issued (the Plan journey screens);
 * - a CRM client lead for that account and one booked consultation in the near future.
 *
 * Runs the real services in the order the screens do. Refuses production, needs `SEED_DEMO_CONFIRM=yes` on a
 * non-local database, and is idempotent: a second run finds the brief, the lead and the booking and does nothing.
 */
const demo = {
    clientEmail: "demo.client@scopewise.example",
    briefText:
        "A booking site for a dental clinic: patients pick a slot, staff manage their own calendars and " +
        "reminders go out before the visit.",
    answers: {
        type: "booking",
        staff: "yes",
        platform: "web",
        pay: "yes",
        integ: "none",
        login: "email",
        phase: "mvp",
    },
    leadProject: "Dental clinic booking site",
} as const;

const main = async (): Promise<number> => {
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { env } = await import("@config/env.js");
    const mongoose = (await import("mongoose")).default;

    if (env.isProduction) {
        console.error("Refusing to seed a demo customer journey in production.");
        return 1;
    }
    const target = new URL(env.MONGODB_URI);
    const confirmed =
        process.env.SEED_DEMO_CONFIRM?.trim() === "yes" || target.hostname === "127.0.0.1";
    if (!confirmed) {
        console.error(
            `Refusing to write to ${target.hostname}. Re-run with SEED_DEMO_CONFIRM=yes.`,
        );
        return 1;
    }

    const { withTransaction } = await import("@shared/database/transaction.js");
    const { UserModel } = await import("@modules/user-auth/models/user.model.js");
    const { BriefModel } = await import("@modules/brief/models/brief.model.js");
    const { CrmLeadModel } = await import("@modules/crm/models/crm-lead.model.js");
    const { ConsultationModel } = await import("@modules/crm/models/consultation.model.js");
    const { StaffModel } = await import("@modules/staff-auth/models/staff.model.js");
    const { briefService } = await import("@modules/brief/services/brief.service.js");
    const { scopeService } = await import("@modules/scope/services/scope.service.js");
    const { scopePackService } = await import("@modules/scope/services/scope-pack.service.js");
    const { estimateSnapshotService } =
        await import("@modules/estimate/services/estimate-snapshot.service.js");
    const { crmService } = await import("@modules/crm/services/crm.service.js");
    const { consultationService } = await import("@modules/crm/services/consultation.service.js");
    const { quoteService } = await import("@modules/quotes/quotes.service.js");
    const { QuoteModel } = await import("@modules/quotes/models/quote.model.js");
    const { sponsorshipService } =
        await import("@modules/marketplace/services/sponsorship.service.js");
    const { CampaignModel } =
        await import("@modules/marketplace/models/sponsorship-campaign.model.js");
    const { LibraryFeatureModel } =
        await import("@modules/library/models/library-feature.model.js");

    try {
        await connectDb();
        const client = await UserModel.findOne({ email: demo.clientEmail }).lean();
        if (!client) {
            console.error("Run the marketplace demo seed first (the demo accounts are missing).");
            return 1;
        }
        const clientId = client._id.toString();
        const created = {
            brief: 0,
            scopePack: 0,
            estimate: 0,
            reviewBrief: 0,
            lead: 0,
            consultation: 0,
        };
        const createdQuotes = { quote: 0, sponsorship: 0 };

        // 1. brief → answers → locked Scope Pack → estimate → submitted
        const existingBrief = await BriefModel.findOne({ userId: client._id }).lean();
        if (existingBrief) {
            console.log("The demo client already has a brief; left unchanged.");
        } else {
            const brief = await briefService.create(clientId, { text: demo.briefText });
            created.brief = 1;
            await scopeService.saveAnswers(clientId, brief.id, {
                version: 0,
                answers: { ...demo.answers },
            });
            await scopePackService.confirm(clientId, brief.id);
            created.scopePack = 1;
            await estimateSnapshotService.create(clientId, brief.id);
            created.estimate = 1;
            await briefService.submit(clientId, brief.id, 1);
            console.log(`Brief, Scope Pack and estimate created for ${demo.clientEmail}.`);
        }

        // 1b. a custom brief, whose estimate always goes to an analyst — the review queue is not empty
        const customText =
            "A custom job board for a recruitment team: roles, applicants, interview scheduling and a " +
            "client portal.";
        const hasReviewBrief = await BriefModel.exists({
            userId: client._id,
            text: customText,
        }).exec();
        if (!hasReviewBrief) {
            const brief = await briefService.create(clientId, { text: customText });
            await scopeService.saveAnswers(clientId, brief.id, {
                version: 0,
                answers: {
                    type: "custom",
                    platform: "web",
                    pay: "yes",
                    integ: "known",
                    login: "social",
                    phase: "full",
                },
            });
            await scopePackService.confirm(clientId, brief.id);
            await estimateSnapshotService.create(clientId, brief.id);
            created.reviewBrief = 1;
            console.log(
                "A custom brief was created; its estimate is waiting in the admin review queue.",
            );
        }

        // 2. an open CRM client lead for the account, so a consultation can be booked against it
        const existingLead = await CrmLeadModel.findOne({
            kind: "client",
            open: true,
            email: demo.clientEmail,
        })
            .select({ _id: 1 })
            .lean()
            .exec();
        let leadId: string | null = existingLead ? existingLead._id.toString() : null;
        if (!leadId) {
            await withTransaction(async (session) => {
                const made = await crmService.createLead(
                    {
                        kind: "client",
                        name: client.name,
                        email: demo.clientEmail,
                        project: demo.leadProject,
                        source: "demo-seed",
                        createdBy: null,
                    },
                    session,
                );
                leadId = made.lead._id.toString();
            });
            created.lead = 1;
        }

        // 3. one consultation booked with a staff member, two days from now
        const owner = await StaffModel.findOne({
            status: "active",
            role: { $in: ["analyst", "admin"] },
        })
            .sort({ name: 1 })
            .select({ _id: 1, name: 1 })
            .lean()
            .exec();
        const leadForConsultation: string | null = leadId;
        if (!leadForConsultation || !owner) {
            console.log("No open client lead or no active analyst; the consultation was skipped.");
        } else {
            const upcoming = await ConsultationModel.exists({
                leadId: leadForConsultation,
                startsAt: { $gt: new Date() },
            }).exec();
            if (upcoming) {
                console.log("A consultation is already booked; left unchanged.");
            } else {
                const startsAt = new Date(Date.now() + 2 * 86_400_000);
                startsAt.setUTCHours(6, 0, 0, 0);
                await withTransaction(async (session) => {
                    await consultationService.book(
                        owner._id.toString(),
                        {
                            leadId: leadForConsultation,
                            startsAt: startsAt.toISOString(),
                            channel: "google-meet",
                            ownerId: owner._id.toString(),
                            questions: [
                                "How many staff take bookings today, and how do they share a calendar?",
                                "Do reminders go out by SMS, email or both?",
                            ],
                        },
                        session,
                    );
                });
                created.consultation = 1;
                console.log(
                    `Consultation booked for ${startsAt.toISOString()} with ${owner.name}.`,
                );
            }
        }

        // 4. one quotation for a demo agency (draft → sent), so the Quotations screen is not empty
        const quotingAgency = await UserModel.findOne({
            email: "demo.agency.northwind@scopewise.example",
        })
            .select({ _id: 1 })
            .lean();
        if (quotingAgency && !(await QuoteModel.exists({ agencyId: quotingAgency._id }))) {
            const quoteId = await withTransaction((session) =>
                quoteService.create(
                    quotingAgency._id.toString(),
                    {
                        title: "Stock dashboard for a 6-branch pharmacy",
                        clientName: "Ruma Akter",
                        clientCompany: "Lazz Pharma",
                        summary:
                            "A stock and expiry dashboard for six branches, with low-stock alerts and a " +
                            "monthly purchase-order list. Twelve weeks, two milestones.",
                        features: [
                            { name: "Branch stock dashboard", amountMinor: 38_000_000 },
                            { name: "Low-stock and expiry alerts", amountMinor: 24_000_000 },
                            { name: "Purchase-order export", amountMinor: 12_000_000 },
                        ],
                        note: "Prices exclude VAT. The estimate is fixed for 14 days.",
                    },
                    session,
                ),
            );
            await withTransaction((session) =>
                quoteService.send(quotingAgency._id.toString(), quoteId, session),
            );
            createdQuotes.quote = 1;
            console.log("A demo quotation was created and sent (private link ready).");
        }

        // 5. one sponsorship campaign (pending) for another demo agency, so Sponsored approvals has a row
        const sponsoringAgency = await UserModel.findOne({
            email: "demo.agency.delta@scopewise.example",
        })
            .select({ _id: 1 })
            .lean();
        const categories = (await LibraryFeatureModel.distinct("category").exec()).slice(0, 2);
        if (
            sponsoringAgency &&
            categories.length > 0 &&
            !(await CampaignModel.exists({ agencyId: sponsoringAgency._id }))
        ) {
            await withTransaction((session) =>
                sponsorshipService.applyAsAgency(
                    sponsoringAgency._id.toString(),
                    {
                        categories,
                        affiliated: false,
                        affiliationDisclosed: false,
                    },
                    session,
                ),
            );
            createdQuotes.sponsorship = 1;
            console.log(
                `A sponsorship campaign is waiting for approval (${categories.join(", ")}).`,
            );
        }

        console.log(
            JSON.stringify(
                {
                    target: `${target.hostname}/${target.pathname.slice(1)}`,
                    created: { ...created, ...createdQuotes },
                },
                null,
                1,
            ),
        );
        return 0;
    } finally {
        await mongoose.disconnect().catch(() => undefined);
        await disconnectDb().catch(() => undefined);
    }
};

main().then(
    (code) => process.exit(code),
    (error) => {
        console.error("Demo journey seed failed", error);
        process.exit(1);
    },
);
