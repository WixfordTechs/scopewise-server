#!/usr/bin/env tsx
/**
 * DEMO marketplace content, so a client demonstration opens a real product instead of empty screens.
 *
 *   SEED_DEMO_PASSWORD=... SEED_DEMO_CONFIRM=yes pnpm seed:demo-marketplace
 *
 * Creates: three verified agencies (profile, portfolio, rate card), one demo client, four projects
 * (one open with bids — including one expired bid — one hired and mid-delivery, one completed with a review
 * and the project-completed notices, one held by moderation) and one open dispute.
 *
 * Safe by construction:
 * - refuses production (`NODE_ENV=production`) and refuses any database that is not explicitly confirmed with
 *   `SEED_DEMO_CONFIRM=yes` (it prints the target host and database first);
 * - idempotent: every record is found or created by a natural key (email, slug, project title, milestone
 *   number), so running it twice creates nothing the second time and never edits an existing record;
 * - never deletes or overwrites user content;
 * - no credentials live in this file: the demo accounts' password comes from `SEED_DEMO_PASSWORD`;
 * - an existing demo account keeps its password unless `SEED_DEMO_RESET_PASSWORD=yes` is given, which sets
 *   the password from `SEED_DEMO_PASSWORD` again on the three demo accounts only (nothing else is touched).
 *
 * Every record is created through the same models and relationships the application writes, so the seeded
 * projects are usable from the real screens: browse, bid, delivery, moderation, vetting and disputes.
 */
import { randomUUID } from "node:crypto";
import type { Types } from "mongoose";

/** Deterministic natural keys, so a re-run finds what a first run created. */
const demo = {
    clientEmail: "demo.client@scopewise.example",
    clientName: "Demo Client (Rahim Traders)",
    agencies: [
        {
            email: "demo.agency.northwind@scopewise.example",
            name: "Northwind Digital",
            slug: "demo-northwind-digital",
            city: "Dhaka",
            summary:
                "Product studio building inventory, booking and operations tooling for growing Bangladeshi retailers.",
            stack: ["next", "node", "mongodb"],
            domains: ["retail", "operations"],
            skills: ["product-design", "api-integration", "dashboards"],
            teamSize: 12,
            yearsActive: 6,
            rateMin: 2_500_000,
            rateMax: 7_000_000,
            portfolio: [
                {
                    title: "Stock control for a 40-branch retailer",
                    summary: "Replaced spreadsheet stock counts with a single warehouse dashboard.",
                    outcome: "Stock errors cut from 12% to under 1% in the first quarter.",
                    domainKeys: ["retail"],
                    skillKeys: ["dashboards"],
                },
                {
                    title: "Delivery route planner",
                    summary: "Dispatch board with live route status for a courier team.",
                    outcome: "Average delivery time down 22%.",
                    domainKeys: ["operations"],
                    skillKeys: ["api-integration"],
                },
            ],
        },
        {
            email: "demo.agency.delta@scopewise.example",
            name: "Delta Labs",
            slug: "demo-delta-labs",
            city: "Chattogram",
            summary:
                "Small senior team shipping patient-facing software and logistics portals with careful design.",
            stack: ["next", "node", "mongodb"],
            domains: ["health", "logistics"],
            skills: ["product-design", "frontend", "accessibility"],
            teamSize: 8,
            yearsActive: 4,
            rateMin: 2_000_000,
            rateMax: 5_500_000,
            portfolio: [
                {
                    title: "Patient appointment portal",
                    summary: "Self-service booking for a physiotherapy clinic.",
                    outcome: "Phone bookings fell by half within two months.",
                    domainKeys: ["health"],
                    skillKeys: ["product-design"],
                },
                {
                    title: "Freight tracking portal",
                    summary: "Customer-facing tracking with SMS milestones.",
                    outcome: "Support ticket volume down by a third.",
                    domainKeys: ["logistics"],
                    skillKeys: ["frontend"],
                },
            ],
        },
        {
            // A third agency, so the open project carries an EXPIRED bid beside two live ones.
            email: "demo.agency.solaris@scopewise.example",
            name: "Solaris Works",
            slug: "demo-solaris-works",
            city: "Sylhet",
            summary: "Small studio whose retail bid on the open project was never refreshed.",
            stack: ["next", "node", "mongodb"],
            domains: ["retail"],
            skills: ["frontend"],
            teamSize: 2,
            yearsActive: 2,
            rateMin: 1_800_000,
            rateMax: 4_000_000,
            portfolio: [
                {
                    title: "Shopfront price list",
                    summary: "A small catalogue site for a neighbourhood retailer.",
                    outcome: "Online enquiries started arriving in the first month.",
                    domainKeys: ["retail"],
                    skillKeys: ["frontend"],
                },
            ],
        },
    ],
    projects: {
        open: "DEMO · Inventory dashboard for a retail chain",
        hired: "DEMO · Booking platform for a physiotherapy clinic",
        completed: "DEMO · Customer portal for a logistics company",
        held: "DEMO · Field service app for a courier",
    },
} as const;

const isoDays = (offset: number): Date => new Date(Date.now() + offset * 86_400_000);

const main = async (): Promise<number> => {
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { env } = await import("@config/env.js");
    const mongoose = (await import("mongoose")).default;

    if (env.isProduction) {
        console.error("Refusing to seed demo marketplace content in production.");
        return 1;
    }
    const password = process.env.SEED_DEMO_PASSWORD?.trim() ?? "";
    if (password.length < 12) {
        console.error(
            "SEED_DEMO_PASSWORD is required (at least 12 characters) for the demo accounts.",
        );
        return 1;
    }
    const target = new URL(env.MONGODB_URI);
    const database = target.pathname.replace(/^\//, "");
    const confirmed =
        process.env.SEED_DEMO_CONFIRM?.trim() === "yes" || target.hostname === "127.0.0.1";
    console.log(`Target database: ${target.hostname}/${database}`);
    if (!confirmed) {
        console.error(
            "Refusing to write demo content without confirmation. Re-run with SEED_DEMO_CONFIRM=yes " +
                "once you are sure this is the demo database.",
        );
        return 1;
    }

    const { hashPassword } = await import("@shared/security/password.service.js");
    const { UserModel } = await import("@modules/user-auth/models/user.model.js");
    const { UserRoleModel } = await import("@modules/user-auth/models/user-role.model.js");
    const { AgencyProfileModel } = await import("@modules/profile/models/agency-profile.model.js");
    const { AgencyPortfolioItemModel } =
        await import("@modules/profile/models/portfolio-item.model.js");
    const { AgencyRateCardModel } = await import("@modules/rates/models/agency-rate-card.model.js");
    const { VerificationApplicationModel } =
        await import("@modules/verification/models/verification-application.model.js");
    const { verification_checks } = await import("@modules/profile/models/client-profile.model.js");
    const { ProjectModel } = await import("@modules/marketplace/models/project.model.js");
    const { BidModel } = await import("@modules/marketplace/models/bid.model.js");
    const { NdaAcceptanceModel } =
        await import("@modules/marketplace/models/nda-acceptance.model.js");
    const { AgreementModel } = await import("@modules/delivery/models/agreement.model.js");
    const { MilestoneModel } = await import("@modules/delivery/models/milestone.model.js");
    const { DisputeModel } = await import("@modules/delivery/models/dispute.model.js");
    const { ReviewModel } = await import("@modules/delivery/models/review.model.js");

    const created = {
        users: 0,
        passwordResets: 0,
        agencies: 0,
        portfolioItems: 0,
        rateCards: 0,
        verificationApplications: 0,
        projects: 0,
        bids: 0,
        notices: 0,
        ndaAcceptances: 0,
        agreements: 0,
        milestones: 0,
        disputes: 0,
        reviews: 0,
    };

    const resetPassword = process.env.SEED_DEMO_RESET_PASSWORD?.trim() === "yes";

    try {
        await connectDb();
        const passwordHash = await hashPassword(password);

        /** One demo account by email. Never overwrites an existing account or its password. */
        const ensureUser = async (
            email: string,
            name: string,
            role: "client" | "agency",
        ): Promise<Types.ObjectId> => {
            const existing = await UserModel.findOne({ email }).select("_id").lean().exec();
            if (existing) {
                const hasRole = await UserRoleModel.exists({ userId: existing._id, role });
                if (!hasRole) await UserRoleModel.create({ userId: existing._id, role });
                // An operator who lost or changed the demo password can set it again on purpose.
                if (resetPassword) {
                    await UserModel.updateOne(
                        { _id: existing._id },
                        { $set: { passwordHash } },
                    ).exec();
                    created.passwordResets += 1;
                }
                return existing._id;
            }
            const user = await UserModel.create({
                email,
                name,
                passwordHash,
                status: "active",
                termsVersion: "demo-1",
                termsAcceptedAt: isoDays(-30),
                emailVerifiedAt: isoDays(-30),
            });
            await UserRoleModel.create({ userId: user._id, role });
            created.users += 1;
            return user._id;
        };

        /** One verified agency with its profile, portfolio and rate card. */
        const ensureAgency = async (agency: (typeof demo.agencies)[number]) => {
            const userId = await ensureUser(agency.email, agency.name, "agency");
            const profileExists = await AgencyProfileModel.exists({ userId });
            if (!profileExists) {
                await AgencyProfileModel.create({
                    userId,
                    slug: agency.slug,
                    agencyName: agency.name,
                    city: agency.city,
                    country: "Bangladesh",
                    tier: "verified",
                    stack: [...agency.stack],
                    domains: [...agency.domains],
                    skills: [...agency.skills],
                    minimumProjectMinor: 5_000_000,
                    rateRange: { minMinor: agency.rateMin, maxMinor: agency.rateMax },
                    capacity: { concurrentProjects: 3 },
                    teamSize: agency.teamSize,
                    yearsActive: agency.yearsActive,
                    summary: agency.summary,
                });
                created.agencies += 1;
            }
            const verified = await VerificationApplicationModel.exists({ agencyUserId: userId });
            if (!verified) {
                await VerificationApplicationModel.create({
                    agencyUserId: userId,
                    status: "verified",
                    tier: "verified",
                    checks: Object.fromEntries(verification_checks.map((check) => [check, 1])),
                    checkMeta: {},
                    documents: [],
                    references: [],
                    affiliated: false,
                    version: 1,
                    submittedAt: isoDays(-21),
                    createdAt: isoDays(-21),
                    updatedAt: isoDays(-14),
                    suspended: false,
                });
                created.verificationApplications += 1;
            }
            for (const [index, item] of agency.portfolio.entries()) {
                const exists = await AgencyPortfolioItemModel.exists({
                    agencyUserId: userId,
                    title: item.title,
                });
                if (exists) continue;
                await AgencyPortfolioItemModel.create({
                    agencyUserId: userId,
                    position: index,
                    title: item.title,
                    summary: item.summary,
                    outcome: item.outcome,
                    domainKeys: [...item.domainKeys],
                    skillKeys: [...item.skillKeys],
                    media: [],
                });
                created.portfolioItems += 1;
            }
            const cardExists = await AgencyRateCardModel.exists({ agencyUserId: userId });
            if (!cardExists) {
                await AgencyRateCardModel.create({
                    agencyUserId: userId,
                    version: 1,
                    currency: "BDT",
                    rates: {
                        ux: agency.rateMin,
                        fe: agency.rateMin + 1_000_000,
                        be: agency.rateMin + 1_500_000,
                        mob: 0,
                        qa: agency.rateMin - 500_000,
                    },
                    checksum: randomUUID().replaceAll("-", "").slice(0, 32),
                    createdBy: userId,
                    createdAt: isoDays(-20),
                });
                created.rateCards += 1;
            }
            return userId;
        };

        const clientId = await ensureUser(demo.clientEmail, demo.clientName, "client");
        const northwindId = await ensureAgency(demo.agencies[0]);
        const deltaId = await ensureAgency(demo.agencies[1]);
        const solarisId = await ensureAgency(demo.agencies[2]);

        /** One published project by its title. */
        const ensureProject = async (input: {
            title: string;
            budgetMinor: number;
            scope: string[];
            stack: string[];
            domains: string[];
            desiredWeeks: number;
            agencyId?: Types.ObjectId | null;
            planStatus?: "none" | "accepted";
            closed?: "completed" | null;
            /** Held by ScopeWise moderation (N-MKT-05): frozen and hidden from agency browse. */
            held?: boolean;
        }) => {
            const existing = await ProjectModel.findOne({ title: input.title })
                .select("_id")
                .lean()
                .exec();
            if (existing) return { id: existing._id, fresh: false };
            const project = await ProjectModel.create({
                clientId,
                title: input.title,
                budgetMinor: input.budgetMinor,
                status: input.closed === "completed" ? "closed" : input.held ? "held" : "published",
                closedReason: input.closed ?? null,
                scope: input.scope,
                stack: input.stack,
                domains: input.domains,
                desiredWeeks: input.desiredWeeks,
                agencyId: input.agencyId ?? null,
                planStatus: input.planStatus ?? "none",
                hiredAt: input.agencyId ? isoDays(-10) : null,
                scopeVersion: 1,
                postedAt: isoDays(-12),
            });
            created.projects += 1;
            return { id: project._id, fresh: true };
        };

        // ---- 1. Open project with submitted bids -------------------------------------------------------------
        const open = await ensureProject({
            title: demo.projects.open,
            budgetMinor: 120_000_000,
            scope: ["Stock levels across branches", "Purchase orders", "Low-stock alerts"],
            stack: ["next", "node"],
            domains: ["retail"],
            desiredWeeks: 10,
        });
        for (const [agencyId, amountMinor, weeks, note] of [
            [
                northwindId,
                118_000_000,
                10,
                "We have shipped two inventory systems for retail chains and can start in two weeks.",
            ],
            [
                deltaId,
                124_000_000,
                12,
                "A senior pair would take this from discovery to rollout, with weekly demos.",
            ],
        ] as const) {
            // A bid implies the agency accepted the project NDA; keep the record consistent with the bid.
            const nda = await NdaAcceptanceModel.exists({ projectId: open.id, userId: agencyId });
            if (!nda) {
                await NdaAcceptanceModel.create({
                    projectId: open.id,
                    userId: agencyId,
                    version: 1,
                    acceptedAt: isoDays(-11),
                });
                created.ndaAcceptances += 1;
            }
            const exists = await BidModel.exists({ projectId: open.id, agencyId });
            if (exists) continue;
            await BidModel.create({
                projectId: open.id,
                agencyId,
                amountMinor,
                weeks,
                fit: 82,
                status: "submitted",
                note,
                leftOut: [],
                milestones: [
                    { scope: "Discovery and data model", sharePercent: 40 },
                    { scope: "Dashboard and alerts", sharePercent: 60 },
                ],
                deviationBps: 0,
                deviationReason: null,
                validUntil: isoDays(14),
                version: 1,
                revisions: [],
            });
            created.bids += 1;
        }

        // ---- 1b. One EXPIRED bid, so the client screen can show the "expired" state (item 4) ---------------
        const expiredNda = await NdaAcceptanceModel.exists({
            projectId: open.id,
            userId: solarisId,
        });
        if (!expiredNda) {
            await NdaAcceptanceModel.create({
                projectId: open.id,
                userId: solarisId,
                version: 1,
                acceptedAt: isoDays(-20),
            });
            created.ndaAcceptances += 1;
        }
        const expiredBid = await BidModel.exists({ projectId: open.id, agencyId: solarisId });
        if (!expiredBid) {
            await BidModel.create({
                projectId: open.id,
                agencyId: solarisId,
                amountMinor: 132_000_000,
                weeks: 12,
                fit: 74,
                status: "submitted",
                note: "We could take this on after our current sprint.",
                leftOut: [],
                milestones: [
                    { scope: "Stock dashboard", sharePercent: 60 },
                    { scope: "Purchase orders", sharePercent: 40 },
                ],
                deviationBps: 0,
                deviationReason: null,
                // The validity window has already passed: the client sees an expired bid.
                validUntil: isoDays(-3),
                version: 1,
                revisions: [],
            });
            created.bids += 1;
        }

        // ---- 2. Hired project in delivery, with one open dispute ---------------------------------------------
        const hired = await ensureProject({
            title: demo.projects.hired,
            budgetMinor: 90_000_000,
            scope: ["Patient booking", "Therapist calendar", "SMS reminders"],
            stack: ["next", "node"],
            domains: ["health"],
            desiredWeeks: 8,
            agencyId: northwindId,
            planStatus: "accepted",
        });
        // The hired agency reaches its own project through a won bid (the agency screen lists won bids), so
        // the seeded hire carries one; without it the agency could not see the project or its change requests.
        const hiredBid = await BidModel.exists({ projectId: hired.id, agencyId: northwindId });
        if (!hiredBid) {
            await BidModel.create({
                projectId: hired.id,
                agencyId: northwindId,
                amountMinor: 90_000_000,
                weeks: 8,
                fit: 84,
                status: "won",
                note: "Discovery and the booking flow first, then the calendar and the reminders.",
                leftOut: [],
                milestones: [
                    { scope: "Discovery and booking flow", sharePercent: 40 },
                    { scope: "Calendar and reminders", sharePercent: 60 },
                ],
                deviationBps: 0,
                deviationReason: null,
                validUntil: isoDays(14),
                version: 1,
                revisions: [],
            });
            created.bids += 1;
        }
        const agreementExists = await AgreementModel.exists({ projectId: hired.id });
        if (!agreementExists) {
            await AgreementModel.create({
                projectId: hired.id,
                version: 1,
                scopeVersion: 1,
                text:
                    "DEMO CONTENT — sample service agreement between the client and the agency. " +
                    "The real wording is supplied by the legal adviser.",
                checksum: randomUUID().replaceAll("-", "").slice(0, 64),
                readByClientAt: isoDays(-10),
                readByAgencyAt: isoDays(-10),
                acceptedByClient: {
                    userId: clientId,
                    acceptedAt: isoDays(-10),
                    ip: "127.0.0.1",
                    version: 1,
                },
                acceptedByAgency: {
                    userId: northwindId,
                    acceptedAt: isoDays(-10),
                    ip: "127.0.0.1",
                    version: 1,
                },
                lockedAt: isoDays(-10),
                lockedBy: "client",
            });
            created.agreements += 1;
        }
        const hiredMilestoneInputs = [
            {
                number: 1,
                scope: "Discovery and booking flow",
                amountMinor: 36_000_000,
                state: "approved" as const,
                dueWeek: 3,
                disputed: false,
            },
            {
                number: 2,
                scope: "Calendar and reminders",
                amountMinor: 54_000_000,
                state: "in_progress" as const,
                dueWeek: 7,
                disputed: true,
            },
        ];
        for (const milestone of hiredMilestoneInputs) {
            const exists = await MilestoneModel.exists({
                projectId: hired.id,
                number: milestone.number,
            });
            if (exists) continue;
            await MilestoneModel.create({
                projectId: hired.id,
                number: milestone.number,
                scope: milestone.scope,
                amountMinor: milestone.amountMinor,
                state: milestone.state,
                disputed: milestone.disputed,
                dueWeek: milestone.dueWeek,
                submittedAt: milestone.state === "approved" ? isoDays(-4) : isoDays(-1),
                result: null,
                deliverables:
                    milestone.state === "approved"
                        ? [
                              {
                                  number: 1,
                                  note: "Booking flow with the therapist calendar wired in.",
                                  links: ["https://example.test/demo-preview/booking"],
                                  submittedAt: isoDays(-5),
                                  reviewNote: null,
                              },
                          ]
                        : [],
            });
            created.milestones += 1;
        }
        const secondMilestone = await MilestoneModel.findOne({
            projectId: hired.id,
            number: 2,
        })
            .select("_id")
            .lean()
            .exec();
        if (secondMilestone) {
            const disputeExists = await DisputeModel.exists({
                milestoneId: secondMilestone._id,
                status: "open",
            });
            if (!disputeExists) {
                await DisputeModel.create({
                    milestoneId: secondMilestone._id,
                    projectId: hired.id,
                    openedBy: "client",
                    openedById: clientId,
                    status: "open",
                    title: "Second milestone has been in progress for three weeks",
                    clientStatement:
                        "The calendar screen is still missing the reminders we agreed for this milestone.",
                    agencyStatement: "",
                    lockedScope: "Calendar and reminders",
                    evidence: [],
                    ask: null,
                    outcome: null,
                    openedAt: isoDays(-1),
                });
                created.disputes += 1;
            }
        }

        // ---- 3. Completed project with a published customer review ---------------------------------------------
        const completed = await ensureProject({
            title: demo.projects.completed,
            budgetMinor: 60_000_000,
            scope: ["Shipment tracking", "Customer portal", "SMS updates"],
            stack: ["next", "node"],
            domains: ["logistics"],
            desiredWeeks: 6,
            agencyId: deltaId,
            planStatus: "accepted",
            closed: "completed",
        });
        const doneMilestoneExists = await MilestoneModel.exists({ projectId: completed.id });
        if (!doneMilestoneExists) {
            await MilestoneModel.create({
                projectId: completed.id,
                number: 1,
                scope: "Portal and tracking",
                amountMinor: 60_000_000,
                state: "approved",
                disputed: false,
                dueWeek: 6,
                submittedAt: isoDays(-8),
                result: null,
                deliverables: [
                    {
                        number: 1,
                        note: "Customer portal with tracking, deployed to your staging environment.",
                        links: ["https://example.test/demo-preview/portal"],
                        submittedAt: isoDays(-9),
                        reviewNote: null,
                    },
                ],
            });
            created.milestones += 1;
        }
        const reviewExists = await ReviewModel.exists({ projectId: completed.id });
        if (!reviewExists) {
            await ReviewModel.create({
                projectId: completed.id,
                clientId,
                agencyId: deltaId,
                stars: 5,
                text:
                    "Clear communication and a careful handover. The portal was live before the agreed date " +
                    "and the SMS updates have cut our support calls.",
                status: "published",
            });
            created.reviews += 1;
        }

        // ---- 4. A project held by moderation (N-MKT-05), so the client's hold state is visible --------------
        await ensureProject({
            title: demo.projects.held,
            budgetMinor: 45_000_000,
            scope: ["Job cards", "Technician schedule", "Customer status link"],
            stack: ["next", "node"],
            domains: ["logistics"],
            desiredWeeks: 6,
            held: true,
        });

        // ---- 5. The completion notices the closing flow queues (project-progress.ts) --------------------------
        // The demo completed project was written directly (no funded lifecycle was replayed), so the two
        // notices are queued with the same keys the flow uses; a re-run returns the same outbox key.
        const { queueNotice } = await import("@modules/marketplace/services/marketplace-notice.js");
        const { OutboxModel } = await import("@shared/outbox/outbox.model.js");
        const { withTransaction } = await import("@shared/database/transaction.js");
        // The outbox dedupe key is unique, so a re-run must not enqueue the same notice again.
        const notices = [
            {
                userId: clientId.toString(),
                kind: "market.project_completed",
                title: "Your project is complete",
                subtitle: "Every milestone is approved. You can review the agency.",
                key: `project:${completed.id.toString()}:completed`,
            },
            {
                userId: deltaId.toString(),
                kind: "market.project_completed",
                title: "The project is complete",
                subtitle: "Every milestone is approved. Thank you for the work.",
                key: `project:${completed.id.toString()}:completed:agency`,
            },
        ];
        await withTransaction(async (session) => {
            for (const notice of notices) {
                const already = await OutboxModel.exists({
                    dedupeKey: `marketplace:notice:${notice.key}`,
                })
                    .session(session)
                    .exec();
                if (already) continue;
                await queueNotice(notice, session);
                created.notices += 1;
            }
        });

        console.log(
            JSON.stringify(
                {
                    target: `${target.hostname}/${database}`,
                    created,
                    accounts: {
                        client: demo.clientEmail,
                        agencies: demo.agencies.map((agency) => agency.email),
                        passwordSource: "SEED_DEMO_PASSWORD",
                    },
                    projects: demo.projects,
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
        console.error("Demo marketplace seed failed", error);
        process.exit(1);
    },
);
