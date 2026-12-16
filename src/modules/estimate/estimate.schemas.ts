import { z } from "zod";
import { estimate_coefficients } from "@modules/estimate/estimate.constants.js";

const priceSideSchema = z
    .object({
        lines: z.array(
            z
                .object({ role: z.enum(["ux", "fe", "be", "mob", "qa"]), minor: z.number().int() })
                .strict(),
        ),
        pmMinor: z.number().int(),
        totalMinor: z.number().int(),
    })
    .strict();

/** Full priced breakdown, for staff. Integer minor units; the rounding rule is N-RATE-01 (half up). */
export const estimatePriceSchema = z
    .object({
        currency: z.string(),
        exponent: z.number().int(),
        rateCardVersion: z.number().int().min(1),
        rounding: z.literal("half_up"),
        pmShareBps: z.number().int(),
        low: priceSideSchema,
        high: priceSideSchema,
    })
    .strict();

/** What a customer may see: the range only, never the rates or the lines (N-AI-01 gate applied by the caller). */
export const estimatePriceRangeSchema = z
    .object({
        currency: z.string(),
        exponent: z.number().int(),
        rateCardVersion: z.number().int().min(1),
        lowMinor: z.number().int(),
        highMinor: z.number().int(),
    })
    .strict();

export const priceBlockedSchema = z.object({ row: z.string(), reason: z.string() }).strict();

/**
 * Estimate preview shapes (M9-T05).
 *
 * The preview takes the feature set the caller derived (M9-T09 will own derivation) and returns hours, roles,
 * weeks and the confidence gate. `price` is the staff breakdown when a rate card is published and complete,
 * otherwise `null` with the reason in `priceBlocked`.
 */

export const estimatePreviewSchema = z
    .object({
        featureKeys: z.array(z.string().trim().min(1).max(64)).min(1).max(40),
        mvpKeys: z.array(z.string().trim().min(1).max(64)).max(40).optional(),
        openQuestions: z.number().int().min(0).max(20).optional(),
        integ: z.enum(["known", "unknown", "ns"]).optional(),
        answers: z.record(z.string().min(1).max(32), z.string().min(1).max(32)).optional(),
    })
    .strict();

export const estimateHoursSchema = z
    .object({
        expectedHours: z.number(),
        lowHours: z.number(),
        highHours: z.number(),
    })
    .strict();

export const estimateConfidenceSchema = z
    .object({
        score: z.number().int().min(0).max(100),
        level: z.enum(["high", "med", "low"]),
        /** N-AI-01: `range` shows the hours, `analyst` routes to review, `no_number` shows nothing. */
        gate: z.enum(["range", "analyst", "no_number"]),
        reason: z.string(),
    })
    .strict();

export const estimatePreviewResponseSchema = z
    .object({
        libraryVersion: z.number().int().min(1),
        libraryFeatures: z.number().int().min(0),
        risk: z.number(),
        full: estimateHoursSchema,
        mvp: estimateHoursSchema,
        roles: z.array(z.object({ name: z.string(), hours: z.number() }).strict()),
        drivers: z.array(
            z.object({ key: z.string(), name: z.string(), hours: z.number() }).strict(),
        ),
        timelineWeeks: z.tuple([z.number().int(), z.number().int()]),
        confidence: estimateConfidenceSchema,
        price: estimatePriceSchema.nullable(),
        priceBlocked: priceBlockedSchema.nullable(),
        coefficients: z.record(z.string(), z.unknown()),
    })
    .strict();

export type EstimatePreviewInput = z.infer<typeof estimatePreviewSchema>;

/** One stored estimate snapshot as the customer sees it (M9-T11, N-AI-01 gate applied). */
export const estimateSnapshotViewSchema = z
    .object({
        briefId: z.string(),
        number: z.number().int().min(1),
        state: z.enum(["valid", "expired", "superseded"]),
        scopePack: z
            .object({ number: z.number().int().min(1), label: z.string(), checksum: z.string() })
            .strict(),
        libraryVersion: z.number().int().min(1),
        rateCardVersion: z.number().int().min(1).nullable(),
        issuedAt: z.iso.datetime(),
        expiresAt: z.iso.datetime(),
        validityDays: z.number().int().min(1),
        supersededAt: z.iso.datetime().nullable(),
        confidence: estimateConfidenceSchema,
        estimated: z
            .object({
                full: estimateHoursSchema,
                mvp: estimateHoursSchema,
                timelineWeeks: z.tuple([z.number().int(), z.number().int()]),
            })
            .strict()
            .nullable(),
        price: estimatePriceRangeSchema.nullable(),
        priceBlocked: priceBlockedSchema.nullable(),
    })
    .strict();

export const estimateSnapshotSummarySchema = z
    .object({
        number: z.number().int().min(1),
        state: z.enum(["valid", "expired", "superseded"]),
        scopePack: z.object({ number: z.number().int().min(1), label: z.string() }).strict(),
        libraryVersion: z.number().int().min(1),
        rateCardVersion: z.number().int().min(1).nullable(),
        gate: z.enum(["range", "analyst", "no_number"]),
        score: z.number().int().min(0).max(100),
        issuedAt: z.iso.datetime(),
        expiresAt: z.iso.datetime(),
    })
    .strict();

export const currentEstimateSnapshotSchema = z
    .object({
        current: estimateSnapshotViewSchema.nullable(),
        latestNumber: z.number().int().min(0),
        nextNumber: z.number().int().min(1),
        pendingChange: z.boolean(),
        validityDays: z.number().int().min(1),
    })
    .strict();

/** The coefficient table, surfaced with each preview so nobody has to read the source to check a number. */
export const estimateCoefficientsForApi = (): Record<string, unknown> => ({
    ...estimate_coefficients,
});
