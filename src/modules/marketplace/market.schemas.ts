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
export const projectListSchema = z.object({ projects: z.array(projectView) }).strict();
export const bidViewSchema = bidView;
export const bidListSchema = z.object({ bids: z.array(bidView) }).strict();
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
