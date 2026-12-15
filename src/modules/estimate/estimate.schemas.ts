import { z } from "zod";
import { estimate_coefficients } from "@modules/estimate/estimate.constants.js";

/**
 * Estimate preview shapes (M9-T05).
 *
 * The preview takes the feature set the caller derived (M9-T09 will own derivation) and returns hours, roles,
 * weeks and the confidence gate. Money is not part of the response yet — `price` is always `null` with the
 * blocking row named, because turning hours into money needs N-RATE-01.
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
        price: z.null(),
        priceBlocked: z.object({ row: z.string(), reason: z.string() }).strict(),
        coefficients: z.record(z.string(), z.unknown()),
    })
    .strict();

export type EstimatePreviewInput = z.infer<typeof estimatePreviewSchema>;

/** The coefficient table, surfaced with each preview so nobody has to read the source to check a number. */
export const estimateCoefficientsForApi = (): Record<string, unknown> => ({
    ...estimate_coefficients,
});
