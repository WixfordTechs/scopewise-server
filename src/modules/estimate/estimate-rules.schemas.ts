import { z } from "zod";
import { estimate_rule_keys } from "@modules/estimate/estimate-rules.constants.js";

const rulesShape = Object.fromEntries(estimate_rule_keys.map((key) => [key, z.number().int()]));
export const estimateRulesValuesSchema = z.object(rulesShape).strict();

/** Only the rules that changed are sent; `version` is the draft's version (0 = no draft yet). */
export const saveEstimateRulesSchema = z
    .object({
        version: z.number().int().min(0),
        rules: z
            .object(
                Object.fromEntries(
                    estimate_rule_keys.map((key) => [key, z.number().int().optional()]),
                ),
            )
            .strict()
            .refine((rules) => Object.keys(rules).length > 0, "Change at least one rule."),
    })
    .strict();
export interface SaveEstimateRulesInput {
    version: number;
    rules: Partial<Record<(typeof estimate_rule_keys)[number], number>>;
}

export const publishEstimateRulesSchema = z
    .object({ note: z.string().trim().max(300).optional() })
    .strict();
export type PublishEstimateRulesInput = z.infer<typeof publishEstimateRulesSchema>;

const iso = z.iso.datetime();
export const estimateRulesVersionSchema = z
    .object({
        version: z.number().int(),
        rules: estimateRulesValuesSchema,
        checksum: z.string(),
        note: z.string().nullable(),
        builtIn: z.boolean(),
        draftedBy: z.string().nullable(),
        publishedBy: z.string().nullable(),
        publishedAt: iso.nullable(),
    })
    .strict();

export const estimateRulesSnapshotSchema = z
    .object({
        draft: z
            .object({
                rules: estimateRulesValuesSchema,
                version: z.number().int(),
                isSet: z.boolean(),
                updatedBy: z.string().nullable(),
                updatedAt: iso.nullable(),
            })
            .strict(),
        published: estimateRulesVersionSchema,
        history: z.array(estimateRulesVersionSchema),
        hasUnpublishedChanges: z.boolean(),
        limits: z.record(z.string(), z.object({ min: z.number(), max: z.number() })),
        labels: z.record(z.string(), z.string()),
    })
    .strict();
