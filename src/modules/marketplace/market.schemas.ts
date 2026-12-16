import { z } from "zod";
import {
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
    })
    .strict();
export const updateProjectSchema = createProjectSchema.partial().strict();

export const placeBidSchema = z
    .object({
        amountMinor: z.number().int().min(1).max(100_000_000_000),
        weeks: z.number().int().min(1).max(260),
        note: z.string().trim().max(500).optional(),
        leftOut: z.array(line).max(20).default([]),
    })
    .strict();

export const planSchema = z
    .object({
        milestones: z
            .array(
                z
                    .object({
                        scope: z.string().trim().min(3).max(500),
                        amountMinor: z.number().int().min(1),
                    })
                    .strict(),
            )
            .min(1)
            .max(10),
    })
    .strict();

export const deliveryNoteSchema = z
    .object({ note: z.string().trim().min(5, "Write a short delivery note.").max(500) })
    .strict();
export const changesNoteSchema = z
    .object({ note: z.string().trim().min(5, "Say what needs to change.").max(500) })
    .strict();

const bidView = z
    .object({
        id: z.string(),
        projectId: z.string(),
        agencyId: z.string(),
        agency: z.string(),
        amountMinor: z.number().int(),
        weeks: z.number().int(),
        note: z.string().nullable(),
        leftOut: z.array(z.string()),
        status: z.enum(bid_statuses),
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
    })
    .strict();
const projectView = z
    .object({
        id: z.string(),
        title: z.string(),
        scope: z.array(z.string()),
        budgetMinor: z.number().int(),
        status: z.enum(project_statuses),
        planStatus: z.enum(plan_statuses),
        hired: z.boolean(),
        postedAt: iso,
        bidCount: z.number().int(),
        /** Only the client sees its own name; an agency sees "Client" until a bid is approved (N-PROF-01). */
        role: z.enum(["client", "agency", "hired_agency"]),
        milestones: z.array(milestoneView),
    })
    .strict();

export const projectViewSchema = projectView;
export const projectListSchema = z
    .object({ projects: z.array(projectView), next: z.string().nullable() })
    .strict();
export const bidViewSchema = bidView;
export const bidListSchema = z
    .object({ bids: z.array(bidView), next: z.string().nullable() })
    .strict();
export const idResultSchema = z.object({ id: z.string() }).strict();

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
            z.object({ id: z.string(), mine: z.boolean(), text: z.string(), at: iso }).strict(),
        ),
        next: z.string().nullable(),
        open: z.boolean(),
    })
    .strict();
export const unreadSchema = z.object({ unread: z.number().int() }).strict();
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
                })
                .strict(),
        ),
        next: z.string().nullable(),
    })
    .strict();
