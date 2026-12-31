import { z } from "zod";
import {
    milestone_delivery_links_max,
    review_statuses,
} from "@modules/delivery/delivery.constants.js";
import {
    bid_rules,
    bid_statuses,
    plan_statuses,
    project_statuses,
} from "@modules/marketplace/marketplace.constants.js";

const iso = z.iso.datetime();
const line = z.string().trim().min(2).max(200);

export const createProjectSchema = z
    .object({
        title: z
            .string()
            .trim()
            .min(5, "Give the project a title of at least 5 characters.")
            .max(200),
        scope: z.array(line).max(30).default([]),
        budgetMinor: z.number().int().min(0).max(100_000_000_000),
        /** Taxonomy keys, as agencies list them on their profile. They drive the fit score. */
        stack: z.array(z.string().trim().min(1).max(64)).max(12).default([]),
        domains: z.array(z.string().trim().min(1).max(64)).max(6).default([]),
        desiredWeeks: z.number().int().min(1).max(260).nullable().default(null),
        /** The client's own brief. A project made from one needs a locked Scope Pack to be published. */
        briefId: z.string().trim().min(1).max(64).nullable().default(null),
    })
    .strict();
export const updateProjectSchema = createProjectSchema.partial().strict();

const bidMilestoneSchema = z
    .object({
        scope: z.string().trim().min(3).max(200),
        sharePercent: z.number().int().min(1).max(100),
    })
    .strict();

/** D3: 1 to 8 milestones whose shares add up to exactly 100. */
const milestoneOutline = z
    .array(bidMilestoneSchema)
    .min(bid_rules.milestones.min)
    .max(bid_rules.milestones.max)
    .refine((rows) => rows.reduce((sum, row) => sum + row.sharePercent, 0) === 100, {
        message: "The milestone shares must add up to exactly 100%.",
    });

/** A bid is a full offer: placing and revising send the same body (D1-D3). */
export const placeBidSchema = z
    .object({
        amountMinor: z.number().int().min(1).max(100_000_000_000),
        weeks: z.number().int().min(1).max(260),
        note: z.string().trim().max(500).optional(),
        leftOut: z.array(line).max(20).default([]),
        milestones: milestoneOutline,
        validDays: z
            .number()
            .int()
            .min(bid_rules.validDays.min)
            .max(bid_rules.validDays.max)
            .default(bid_rules.validDays.default),
        /** Required by the service only when the price is more than 30% from the client's budget (D1). */
        deviationReason: z.string().trim().max(bid_rules.deviationReasonLength.max).optional(),
    })
    .strict();
export const reviseBidSchema = placeBidSchema;

export const planSchema = z
    .object({
        milestones: z
            .array(
                z
                    .object({
                        scope: z.string().trim().min(3).max(500),
                        amountMinor: z.number().int().min(1),
                        /** Weeks from the project start. Shown on the schedule; a late week never blocks anything. */
                        dueWeek: z.number().int().min(1).max(260).nullable().default(null),
                    })
                    .strict(),
            )
            .min(1)
            .max(10),
    })
    .strict();

/** A submission carries a note and up to five links; files join in R5, so nothing is uploaded here. */
export const deliveryNoteSchema = z
    .object({
        note: z.string().trim().min(5, "Write a short delivery note.").max(500),
        links: z
            .array(
                z
                    .url("Each link has to be a full address.")
                    .max(500)
                    .refine((value) => value.startsWith("https://"), {
                        message: "Links have to start with https://.",
                    }),
            )
            .max(milestone_delivery_links_max, "Up to five links per submission.")
            .default([]),
    })
    .strict();
/** The agency may move a milestone's due week while it has not started; the week never blocks anything (D6). */
export const dueWeekSchema = z
    .object({ dueWeek: z.number().int().min(1).max(260).nullable() })
    .strict();
export const changesNoteSchema = z
    .object({ note: z.string().trim().min(5, "Say what needs to change.").max(500) })
    .strict();

const bidView = z
    .object({
        id: z.string(),
        projectId: z.string(),
        /** The project's title, so an agency's own bid list can name what it bid on. */
        projectTitle: z.string(),
        agencyId: z.string(),
        agency: z.string(),
        amountMinor: z.number().int(),
        weeks: z.number().int(),
        note: z.string().nullable(),
        leftOut: z.array(z.string()),
        status: z.enum(bid_statuses),
        milestones: z.array(bidMilestoneSchema),
        /** Signed, in basis points of the client's budget; null on bids placed before the rule existed. */
        deviationBps: z.number().int().nullable(),
        deviationReason: z.string().nullable(),
        validUntil: iso.nullable(),
        /** True once `validUntil` has passed; an expired bid cannot be shortlisted or hired. */
        expired: z.boolean(),
        version: z.number().int(),
        revisionCount: z.number().int(),
        createdAt: iso,
    })
    .strict();
const milestoneView = z
    .object({
        id: z.string(),
        number: z.number().int(),
        scope: z.string(),
        amountMinor: z.number().int(),
        state: z.string(),
        disputed: z.boolean(),
        funded: z.boolean(),
        submittedAt: iso.nullable(),
        /** Weeks from the project start; shown on the schedule and never enforced (D6). */
        dueWeek: z.number().int().nullable(),
        revisionCount: z.number().int(),
        /** How many times this milestone may still be sent back; two in its whole life (D6). */
        revisionsLeft: z.number().int(),
        /** Every submission, oldest first, so an earlier round is never overwritten (R4-03). */
        deliverables: z.array(
            z
                .object({
                    number: z.number().int(),
                    note: z.string(),
                    links: z.array(z.string()),
                    submittedAt: iso,
                    reviewNote: z.string().nullable(),
                })
                .strict(),
        ),
    })
    .strict();
const projectView = z
    .object({
        id: z.string(),
        title: z.string(),
        scope: z.array(z.string()),
        stack: z.array(z.string()),
        domains: z.array(z.string()),
        desiredWeeks: z.number().int().nullable(),
        briefId: z.string().nullable(),
        /** What the asking agency must sign before bidding; null for the client. */
        nda: z
            .object({
                required: z.boolean(),
                version: z.number().int().nullable(),
                accepted: z.boolean(),
            })
            .strict()
            .nullable(),
        scopePackNumber: z.number().int().nullable(),
        /** The asking agency's own fit for this project; null for the client, or when nothing can be matched. */
        fit: z.number().int().nullable(),
        budgetMinor: z.number().int(),
        status: z.enum(project_statuses),
        planStatus: z.enum(plan_statuses),
        hired: z.boolean(),
        postedAt: iso,
        bidCount: z.number().int(),
        /** The client's own review of the hired agency, once sent; null for an agency or before a review. */
        review: z
            .object({
                stars: z.number().int(),
                status: z.enum(review_statuses),
                at: iso,
            })
            .strict()
            .nullable(),
        /** Only the client sees its own name; an agency sees "Client" until a bid is approved (N-PROF-01). */
        role: z.enum(["client", "agency", "hired_agency"]),
        milestones: z.array(milestoneView),
    })
    .strict();

export const projectViewSchema = projectView;
export const projectListSchema = z
    .object({
        projects: z.array(projectView),
        next: z.string().nullable(),
        /** Projects left out because the agency's fit is below the minimum (ask with includeBelow=true). */
        hiddenBelowFit: z.number().int().default(0),
    })
    .strict();
export const bidViewSchema = bidView;

export const ndaAcceptedSchema = z
    .object({ version: z.number().int(), acceptedAt: z.string() })
    .strict();

export const compareQuerySchema = z
    .object({
        sort: z.enum(["fit", "price", "weeks", "newest"]).default("fit"),
        /** Bids below the minimum fit are not listed unless the client asks to see them. */
        includeBelow: z
            .enum(["true", "false"])
            .default("false")
            .transform((value) => value === "true"),
    })
    .strict();

const compareBid = bidView.extend({
    /** The agency's fit for this project with this bid; null when the project names nothing to match. */
    fit: z.number().int().nullable(),
    factors: z.array(
        z
            .object({
                key: z.string(),
                label: z.string(),
                weight: z.number(),
                score: z.number().int().nullable(),
            })
            .strict(),
    ),
    listed: z.boolean(),
    /** True once the client approved a connection (or hired): contact details may be shared. */
    connected: z.boolean(),
    labels: z.array(z.enum(["BEST MATCH", "SPONSORED", "AFFILIATED"])),
    tier: z.enum(["listed", "verified", "proven"]).nullable(),
    teamSize: z.number().int().nullable(),
    reviews: z.object({ average: z.number().nullable(), count: z.number().int() }).strict(),
    responseHours: z.number().nullable(),
});
export const compareViewSchema = z
    .object({
        bids: z.array(compareBid),
        /** Bids left out because their fit is below the minimum; ask with `includeBelow=true` to see them. */
        hiddenBelowFit: z.number().int(),
        minimumFit: z.number().int(),
        /** True when the project has more bids than the comparison reads. */
        cut: z.boolean(),
    })
    .strict();
export const bidListSchema = z
    .object({ bids: z.array(bidView), next: z.string().nullable() })
    .strict();
export const idResultSchema = z.object({ id: z.string() }).strict();

export const activityListSchema = z
    .object({
        activity: z.array(
            z
                .object({
                    id: z.string(),
                    at: iso,
                    actor: z.enum(["client", "agency", "system"]),
                    kind: z.string(),
                    text: z.string(),
                    refId: z.string().nullable(),
                })
                .strict(),
        ),
    })
    .strict();

/** The agreement as one party sees it (R4-02): the current version, its stage and both sides' records. */
export const agreementViewSchema = z
    .object({
        project: z.string(),
        party: z.enum(["client", "agency"]),
        /** 0 while no version exists yet. */
        version: z.number().int(),
        stage: z.enum(["required", "draft", "reviewed", "signed", "acknowledged", "locked"]),
        text: z.string().nullable(),
        checksum: z.string().nullable(),
        createdAt: iso.nullable(),
        lockedAt: iso.nullable(),
        lockedBy: z.enum(["client", "agency"]).nullable(),
        /** Your own record, with the address your acceptance came from. */
        you: z
            .object({
                readAt: iso.nullable(),
                acceptedAt: iso.nullable(),
                acceptedVersion: z.number().int().nullable(),
                ip: z.string().nullable(),
            })
            .strict(),
        /** The other party's record. Its address is deliberately not sent. */
        them: z
            .object({
                readAt: iso.nullable(),
                acceptedAt: iso.nullable(),
                acceptedVersion: z.number().int().nullable(),
            })
            .strict(),
    })
    .strict();

export const changeListSchema = z
    .object({
        changes: z.array(
            z
                .object({
                    id: z.string(),
                    request: z.string(),
                    costMinor: z.number().int(),
                    weeks: z.number(),
                    status: z.enum(["awaiting", "approved", "rejected"]),
                    mine: z.boolean(),
                    createdAt: z.string(),
                })
                .strict(),
        ),
    })
    .strict();
export const disputeListSchema = z
    .object({
        disputes: z.array(
            z
                .object({
                    id: z.string(),
                    milestoneId: z.string(),
                    title: z.string(),
                    status: z.enum(["open", "info", "resolved"]),
                    openedByMe: z.boolean(),
                    /** The files each side put in, by name (R5-04). */
                    evidence: z.array(
                        z
                            .object({ party: z.enum(["client", "agency"]), file: z.string() })
                            .strict(),
                    ),
                    question: z.string().nullable(),
                    outcome: z
                        .object({
                            kind: z.enum(["release", "refund", "split"]),
                            agencyPercent: z.number(),
                            reason: z.string(),
                        })
                        .strict()
                        .nullable(),
                    openedAt: z.string(),
                })
                .strict(),
        ),
    })
    .strict();

export const pageQuerySchema = z
    .object({
        limit: z.coerce.number().int().min(1).max(50).default(20),
        cursor: z.string().trim().min(1).max(512).optional(),
    })
    .strict();

const keyList = z
    .string()
    .trim()
    .max(400)
    .transform((value) =>
        value
            .split(",")
            .map((key) => key.trim())
            .filter(Boolean)
            .slice(0, 12),
    );

/** Browse filters (R1-06). Defaults: newest first, partners below the minimum fit not listed (X-MKT-01). */
export const browseQuerySchema = pageQuerySchema.extend({
    q: z.string().trim().min(1).max(80).optional(),
    stack: keyList.optional(),
    domain: keyList.optional(),
    minBudgetMinor: z.coerce.number().int().min(0).optional(),
    maxBudgetMinor: z.coerce.number().int().min(0).optional(),
    sort: z.enum(["newest", "fit", "budget"]).default("newest"),
    includeBelow: z
        .enum(["true", "false"])
        .default("false")
        .transform((value) => value === "true"),
});

export const sponsorshipApplySchema = z
    .object({
        categories: z.array(z.string().trim().min(1).max(80)).min(1).max(10),
        affiliated: z.boolean(),
        affiliationDisclosed: z.boolean(),
    })
    .strict();
export const sponsorshipViewSchema = z
    .object({
        campaign: z
            .object({
                id: z.string(),
                status: z.string(),
                categories: z.array(z.string()),
                since: iso,
                impressions: z.number().int(),
                clicks: z.number().int(),
                reason: z.string().nullable(),
                /** The placement fee collection: one-off per campaign, sandbox only today. */
                amountMinor: z.number().int(),
                paymentStatus: z.string(),
                paidAt: iso.nullable(),
                paymentSandbox: z.boolean(),
            })
            .strict()
            .nullable(),
        canApply: z.boolean(),
        blockedReason: z.string().nullable(),
        categories: z.array(z.string()),
    })
    .strict();
export const walletViewSchema = z
    .object({
        agencyName: z.string(),
        availableMinor: z.number().int(),
        minimumMinor: z.number().int(),
        methods: z.array(z.string()),
        payouts: z.array(
            z
                .object({
                    id: z.string(),
                    amountMinor: z.number().int(),
                    method: z.string(),
                    status: z.string(),
                    requestedAt: iso,
                    paidAt: iso.nullable(),
                })
                .strict(),
        ),
        next: z.string().nullable(),
    })
    .strict();
/** What an agency has earned: one line per released milestone, newest first, with the fee taken. */
export const walletEarningsSchema = z
    .object({
        /** Everything released to this agency so far, after ScopeWise's fee. */
        totalMinor: z.number().int(),
        items: z.array(
            z
                .object({
                    fundId: z.string(),
                    projectId: z.string(),
                    projectTitle: z.string(),
                    milestoneNumber: z.number().int(),
                    milestoneScope: z.string(),
                    /** What the client funded for the milestone. */
                    grossMinor: z.number().int(),
                    /** The platform fee taken out of it. */
                    feeMinor: z.number().int(),
                    /** What reached the agency: the gross less the fee. */
                    netMinor: z.number().int(),
                    releasedAt: iso,
                })
                .strict(),
        ),
        next: z.string().nullable(),
    })
    .strict();
export const threadListSchema = z
    .object({
        threads: z.array(
            z
                .object({
                    agencyId: z.string(),
                    agency: z.string(),
                    lastText: z.string(),
                    lastAt: iso.nullable(),
                    unread: z.number().int(),
                })
                .strict(),
        ),
    })
    .strict();
export const messageListSchema = z
    .object({
        messages: z.array(
            z
                .object({
                    id: z.string(),
                    mine: z.boolean(),
                    text: z.string(),
                    at: iso,
                    /** Files carried by the message (R5-03); empty for a plain message. */
                    files: z.array(
                        z
                            .object({
                                id: z.string(),
                                filename: z.string(),
                                url: z.string(),
                                /** When the signed download link stops working (X-FILE-02). */
                                urlExpiresAt: iso.nullable(),
                                contentType: z.string(),
                                bytes: z.number().int(),
                            })
                            .strict(),
                    ),
                })
                .strict(),
        ),
        next: z.string().nullable(),
        open: z.boolean(),
    })
    .strict();
export const unreadSchema = z.object({ unread: z.number().int() }).strict();
/**
 * The agency's honest subscription/entitlement state while billing is pending (D4, R6-09), plus the current
 * period and its sandbox payment state. A sandbox-paid period never grants a paid entitlement.
 */
export const subscriptionStatusSchema = z
    .object({
        billingConfigured: z.literal(false),
        paidEntitlement: z.literal(false),
        gate: z.literal("off"),
        allowed: z.literal(true),
        basis: z.literal("D4"),
        reason: z.string(),
        period: z.object({ start: z.iso.datetime(), end: z.iso.datetime() }).strict(),
        amountMinor: z.number().int().nullable(),
        /** The provider boundary: no recurring charge exists, so each period is collected by hand. */
        capability: z
            .object({
                recurring: z.literal(false),
                manualCollection: z.literal(true),
                note: z.string(),
            })
            .strict(),
        subscription: z
            .object({
                id: z.string(),
                plan: z.string(),
                status: z.string(),
                paymentStatus: z.string(),
                amountMinor: z.number().int(),
                periodStart: z.iso.datetime(),
                periodEnd: z.iso.datetime(),
                paidAt: z.iso.datetime().nullable(),
                sandbox: z.boolean(),
            })
            .strict()
            .nullable(),
        payments: z.array(
            z
                .object({
                    id: z.string(),
                    orderId: z.string(),
                    providerOrderId: z.string().nullable(),
                    status: z.string(),
                    amountMinor: z.number().int(),
                    currency: z.string(),
                    environment: z.enum(["sandbox", "live"]),
                    sandbox: z.boolean(),
                    realMoneyReceived: z.literal(false),
                    checkoutUrl: z.string().nullable(),
                    createdAt: z.iso.datetime(),
                    verifiedAt: z.iso.datetime().nullable(),
                })
                .strict(),
        ),
    })
    .strict();

export const inboxViewSchema = z
    .object({
        threads: z.array(
            z
                .object({
                    projectId: z.string(),
                    project: z.string(),
                    agencyId: z.string(),
                    counterpart: z.string(),
                    lastText: z.string(),
                    lastAt: iso,
                    unread: z.number().int(),
                    starred: z.boolean(),
                    archived: z.boolean(),
                    /** Your own private note on this conversation. */
                    note: z.string(),
                })
                .strict(),
        ),
        next: z.string().nullable(),
    })
    .strict();
