import { z } from "zod";
import { review_statuses } from "@modules/delivery/delivery.constants.js";
import {
    bid_statuses,
    campaign_statuses,
    flag_actions,
    flag_kinds,
    flag_severities,
    hide_reasons,
    project_statuses,
} from "@modules/marketplace/marketplace.constants.js";

const reason = z.string().trim().min(5, "Give a reason of at least 5 characters.").max(500);

export const projectReasonSchema = z.object({ reason }).strict();
export const hideBidSchema = z.object({ reason: z.enum(hide_reasons) }).strict();
export const resolveFlagSchema = z
    .object({ action: z.enum(flag_actions), reason: reason.optional() })
    .strict();
export const campaignReasonSchema = z.object({ reason }).strict();
export const emptyBodySchema = z.object({}).strict();

export type ProjectReasonInput = z.infer<typeof projectReasonSchema>;
export type ResolveFlagInput = z.infer<typeof resolveFlagSchema>;

const iso = z.iso.datetime();

export const moderationSnapshotSchema = z
    .object({
        flags: z.array(
            z
                .object({
                    id: z.string(),
                    kind: z.enum(flag_kinds),
                    severity: z.enum(flag_severities),
                    agency: z.string(),
                    agencyId: z.string(),
                    location: z.string(),
                    text: z.string(),
                    at: iso,
                    status: z.enum(["open", "resolved"]),
                    strikes: z.number().int(),
                    projectId: z.string().nullable(),
                    resolution: z.enum(flag_actions).nullable(),
                })
                .strict(),
        ),
        projects: z.array(
            z
                .object({
                    id: z.string(),
                    title: z.string(),
                    client: z.string(),
                    budgetMinor: z.number().int(),
                    status: z.enum(project_statuses),
                    postedAt: iso,
                    reason: z.string().nullable(),
                    scope: z.array(z.string()),
                })
                .strict(),
        ),
        bids: z.array(
            z
                .object({
                    id: z.string(),
                    projectId: z.string(),
                    agency: z.string(),
                    amountMinor: z.number().int(),
                    weeks: z.number().int(),
                    fit: z.number().nullable(),
                    at: iso,
                    status: z.enum(bid_statuses),
                    note: z.string().nullable(),
                    leftOut: z.array(z.string()),
                    hideReason: z.string().nullable(),
                    previousStatus: z.enum(bid_statuses).nullable(),
                })
                .strict(),
        ),
        ndas: z.array(
            z
                .object({
                    id: z.string(),
                    project: z.string(),
                    party: z.string(),
                    acceptedBy: z.string(),
                    version: z.number().int(),
                    at: iso,
                })
                .strict(),
        ),
        reviews: z.array(
            z
                .object({
                    id: z.string(),
                    agency: z.string(),
                    client: z.string(),
                    stars: z.number().int(),
                    text: z.string(),
                    at: iso,
                    status: z.enum(review_statuses),
                })
                .strict(),
        ),
        /** True when a list was cut at the snapshot limit. */
        truncated: z.boolean(),
    })
    .strict();

/** X-MSG-01: the conversation a flag points at, read-only and only for the flagged project + agency. */
export const flagThreadSchema = z
    .object({
        flagId: z.string(),
        projectId: z.string(),
        project: z.string(),
        client: z.string(),
        agencyId: z.string(),
        agency: z.string(),
        messages: z.array(
            z
                .object({
                    id: z.string(),
                    from: z.enum(["client", "agency", "other"]),
                    text: z.string(),
                    at: iso,
                    files: z.array(
                        z
                            .object({
                                filename: z.string(),
                                bytes: z.number().int(),
                            })
                            .strict(),
                    ),
                })
                .strict(),
        ),
    })
    .strict();

export const sponsorshipSnapshotSchema = z
    .object({
        campaigns: z.array(
            z
                .object({
                    id: z.string(),
                    agency: z.string(),
                    categories: z.array(z.string()),
                    status: z.enum(campaign_statuses),
                    sinceAt: iso,
                    verified: z.boolean(),
                    affiliated: z.boolean(),
                    affiliationDisclosed: z.boolean(),
                    impressions: z.number().int(),
                    clicks: z.number().int(),
                    reason: z.string().nullable(),
                    /** The placement fee and whether it has been collected (sandbox only today). */
                    amountMinor: z.number().int(),
                    paymentStatus: z.string(),
                    paidAt: iso.nullable(),
                })
                .strict(),
        ),
    })
    .strict();
