import { z } from "zod";
import {
    ai_daily_token_budget_max,
    ai_golden_brief_length,
    ai_golden_feature_pattern,
    ai_golden_features_max,
    ai_golden_page_max,
    ai_golden_page_size,
    ai_golden_title_length,
    ai_model_length,
    ai_per_call_token_cap_max,
    ai_prompt_pattern,
    ai_tasks,
} from "@modules/ai/ai.constants.js";

const model = z.string().trim().min(ai_model_length.min).max(ai_model_length.max);
const prompt = z
    .string()
    .trim()
    .regex(
        ai_prompt_pattern,
        "Use a version id such as p-13: lowercase letters, digits, dot, dash.",
    );

const routing = z
    .array(z.object({ task: z.enum(ai_tasks), model }).strict())
    .superRefine((value, ctx) => {
        const seen = new Set(value.map((entry) => entry.task));
        if (seen.size !== value.length) {
            ctx.addIssue({ code: "custom", message: "Route each task once." });
        }
        for (const task of ai_tasks) {
            if (!seen.has(task)) {
                ctx.addIssue({ code: "custom", message: `Choose a model for ${task}.` });
            }
        }
    });

export const configShapeSchema = z.object({
    prompt: z.string(),
    primary: z.string(),
    fallback: z.string(),
    routing: z.array(z.object({ task: z.enum(ai_tasks), model: z.string() })),
});

/** A proposal carries the state version it was made against, so it cannot silently replace a newer one. */
export const proposeAiSchema = z
    .object({
        version: z.number().int().min(0),
        prompt,
        primary: model,
        fallback: model,
        routing,
    })
    .strict()
    .superRefine((value, ctx) => {
        if (value.primary === value.fallback) {
            ctx.addIssue({
                code: "custom",
                path: ["fallback"],
                message: "The fallback must be a different model from the primary.",
            });
        }
    });

export const aiStateVersionSchema = z.object({ version: z.number().int().min(0) }).strict();

export const saveAiSettingsSchema = z
    .object({
        /** 0 = nothing saved yet; otherwise compare-and-set. */
        version: z.number().int().min(0),
        dailyTokenBudget: z.number().int().min(0).max(ai_daily_token_budget_max).optional(),
        perCallTokenCap: z.number().int().min(1).max(ai_per_call_token_cap_max).optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
        if (value.dailyTokenBudget === undefined && value.perCallTokenCap === undefined) {
            ctx.addIssue({
                code: "custom",
                path: ["dailyTokenBudget"],
                message: "Change a limit, or cancel.",
            });
        }
    });

export const createGoldenCaseSchema = z
    .object({
        title: z.string().trim().min(ai_golden_title_length.min).max(ai_golden_title_length.max),
        language: z.enum(["en", "bn"]),
        brief: z.string().trim().min(ai_golden_brief_length.min).max(ai_golden_brief_length.max),
        expectedFeatures: z
            .array(z.string().regex(ai_golden_feature_pattern))
            .min(1, "List at least one feature the analysis must find.")
            .max(ai_golden_features_max),
    })
    .strict();

export const goldenCasesQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(ai_golden_page_max).default(ai_golden_page_size),
});
export type GoldenCasesQuery = z.infer<typeof goldenCasesQuerySchema>;

export type ProposeAiInput = z.infer<typeof proposeAiSchema>;
export type SaveAiSettingsInput = z.infer<typeof saveAiSettingsSchema>;
export type CreateGoldenCaseInput = z.infer<typeof createGoldenCaseSchema>;
export type AiStateVersionInput = z.infer<typeof aiStateVersionSchema>;

/* ------------------------------ response shapes ------------------------------ */

const evaluationSchema = z.object({
    id: z.number().int(),
    configVersion: z.number().int(),
    prompt: z.string(),
    model: z.string(),
    precision: z.number(),
    recall: z.number(),
    cases: z.number().int(),
    passes: z.boolean(),
    stale: z.boolean(),
    at: z.string(),
});

const versionedConfigSchema = configShapeSchema.extend({
    version: z.number().int(),
    checksum: z.string(),
    createdAt: z.string(),
});

export const aiSnapshotSchema = z.object({
    /** The state version every proposal command must echo back. */
    version: z.number().int(),
    settings: z.object({
        dailyTokenBudget: z.number().int(),
        perCallTokenCap: z.number().int(),
        version: z.number().int(),
        isSet: z.boolean(),
    }),
    budget: z.object({
        dailyTokenBudget: z.number().int(),
        usedToday: z.number().int(),
        exhausted: z.boolean(),
    }),
    /** False until M9-T08 plugs a provider in: evaluation and live calls cannot run. */
    evaluatorConfigured: z.boolean(),
    /** The provider's default model name from the environment, to prefill a proposal. */
    defaultModel: z.string().nullable(),
    gate: z.object({ precision: z.number(), recall: z.number() }),
    tasks: z.array(z.object({ key: z.enum(ai_tasks), label: z.string() })),
    live: versionedConfigSchema.nullable(),
    pending: z
        .object({ config: versionedConfigSchema, evaluation: evaluationSchema.nullable() })
        .nullable(),
    evaluations: z.array(evaluationSchema),
    usage: z.object({
        daily: z.array(
            z.object({ day: z.string(), tokens: z.number().int(), calls: z.number().int() }),
        ),
        byTask: z.array(
            z.object({
                task: z.enum(ai_tasks),
                label: z.string(),
                calls: z.number().int(),
                avgTokens: z.number().int(),
                failedCalls: z.number().int(),
            }),
        ),
    }),
    goldenSet: z.object({ active: z.number().int(), failing: z.number().int() }),
    /** Models and prompts seen in earlier versions, to suggest in the proposal form. */
    known: z.object({ models: z.array(z.string()), prompts: z.array(z.string()) }),
});
export type AiSnapshot = z.infer<typeof aiSnapshotSchema>;

export const goldenCaseSchema = z.object({
    id: z.string(),
    key: z.string(),
    title: z.string(),
    language: z.enum(["en", "bn"]),
    features: z.number().int(),
    last: z.enum(["pass", "fail"]).nullable(),
    createdAt: z.string(),
});

export const goldenCasesPageSchema = z.object({
    items: z.array(goldenCaseSchema),
    meta: z.object({ limit: z.number().int(), hasNext: z.boolean() }),
});

export type GoldenCasesPage = z.infer<typeof goldenCasesPageSchema>;
