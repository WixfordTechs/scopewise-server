import { z } from "zod";
import { reviewSummarySchema } from "@modules/review/review.schemas.js";
import { staff_roles } from "@modules/staff-auth/constants/staff-auth.constants.js";

/** Periods the Admin overview UI offers. Kept in one place for validation and docs. */
export const overview_periods = [7, 30, 90] as const;
export type OverviewPeriod = (typeof overview_periods)[number];

/**
 * Strict query contract: only the three UI periods are accepted, and an
 * unknown query parameter is rejected instead of ignored.
 */
export const overviewQuerySchema = z
    .object({
        period: z.coerce
            .number()
            .int()
            .refine(
                (value): value is OverviewPeriod =>
                    (overview_periods as readonly number[]).includes(value),
                { message: "period must be 7, 30 or 90" },
            )
            .default(30),
    })
    .strict();

/**
 * A KPI that is either computed now or explicitly owned by a later milestone.
 * A value is `available` only when it is counted from a real collection; every other KPI stays
 * `pending` and names the milestone that owns it, so no demonstration number can pass as data.
 */
export const overviewMetricSchema = z.discriminatedUnion("status", [
    z.object({ status: z.literal("available"), value: z.number() }),
    z.object({
        status: z.literal("pending"),
        milestone: z.string(),
        reason: z.string(),
    }),
]);

export const overviewSectionSchema = z.discriminatedUnion("status", [
    z.object({ status: z.literal("available") }),
    z.object({
        status: z.literal("pending"),
        milestone: z.string(),
        reason: z.string(),
    }),
]);

/** One funnel stage: a label and the count of records in it for the selected period. */
export const overviewFunnelRowSchema = z
    .object({ label: z.string(), count: z.number().int().min(0) })
    .strict();

export const overviewFunnelSchema = z.discriminatedUnion("status", [
    z.object({ status: z.literal("available"), rows: z.array(overviewFunnelRowSchema) }),
    z.object({
        status: z.literal("pending"),
        milestone: z.string(),
        reason: z.string(),
    }),
]);

/**
 * Stable overview contract. Every KPI the UI can render is present in the same
 * place for both variants; unavailable values carry an owning milestone so no
 * demonstration number can be mistaken for production data.
 */
export const overviewMetricsSchema = z.object({
    revenue: overviewMetricSchema,
    releasedToAgencies: overviewMetricSchema,
    activeProjects: overviewMetricSchema,
    clientMoneyHeld: overviewMetricSchema,
    payoutsWaiting: overviewMetricSchema,
    openReviews: overviewMetricSchema,
    assignedToMe: overviewMetricSchema,
    medianTurnaround: overviewMetricSchema,
    slaAtRisk: overviewMetricSchema,
    consultationsToday: overviewMetricSchema,
    agenciesToVet: overviewMetricSchema,
    estimateAccuracy: overviewMetricSchema,
});

/**
 * The analyst's "oldest reviews" list. It reuses the Review Queue's own summary shape, so the
 * dashboard can never show a row the queue would not (no brief, no scope text — summaries only).
 */
export const overviewOldestReviewsSchema = z.discriminatedUnion("status", [
    z.object({ status: z.literal("available"), items: z.array(reviewSummarySchema) }),
    z.object({
        status: z.literal("pending"),
        milestone: z.string(),
        reason: z.string(),
    }),
]);

export const overviewSectionsSchema = z.object({
    keyMetric: overviewSectionSchema,
    clientFunnel: overviewFunnelSchema,
    agencyFunnel: overviewFunnelSchema,
    targets: overviewSectionSchema,
    oldestReviews: overviewOldestReviewsSchema,
});

export const overviewResponseSchema = z.object({
    viewer: z.object({
        id: z.string(),
        name: z.string().nullable(),
        role: z.enum(staff_roles),
    }),
    period: z.union([z.literal(7), z.literal(30), z.literal(90)]),
    variant: z.enum(["admin", "analyst"]),
    generatedAt: z.iso.datetime(),
    metrics: overviewMetricsSchema,
    sections: overviewSectionsSchema,
});

export type OverviewResponse = z.infer<typeof overviewResponseSchema>;
