import { z } from "zod";
import { question_ids } from "@modules/scope/questions.js";
import { scope_item_statuses } from "@modules/scope/scope.derive.js";

/**
 * Answer and scope shapes (M9-T09).
 *
 * `answers` is a map of question id → option value; the service checks each key and option against the catalog so
 * a typo in a client cannot become a stored answer. `version: 0` means "no answers saved yet" — the first save
 * creates the row, every later one is a compare-and-set.
 */

export const saveAnswersSchema = z
    .object({
        version: z.number().int().min(0),
        answers: z.partialRecord(z.enum(question_ids), z.string().trim().min(1).max(32)),
    })
    .strict();

export const scopeItemSchema = z
    .object({
        itemId: z.string(),
        featureKey: z.string().nullable(),
        name: z.string(),
        status: z.enum(scope_item_statuses),
        questionId: z.string(),
        note: z.string().nullable(),
        mvp: z.boolean(),
    })
    .strict();

export const scopeSchema = z
    .object({
        items: z.array(scopeItemSchema),
        features: z.array(z.object({ key: z.string(), mvp: z.boolean() }).strict()),
        openQuestions: z.array(z.object({ questionId: z.string(), text: z.string() }).strict()),
    })
    .strict();

export const scopeViewSchema = z
    .object({
        briefId: z.string(),
        version: z.number().int().min(0),
        answers: z.record(z.string(), z.string()),
        scope: scopeSchema,
        derivedAt: z.iso.datetime(),
        /** The questions still worth asking, given the answers so far. */
        nextQuestions: z.array(
            z.object({ id: z.string(), title: z.string(), options: z.array(z.string()) }).strict(),
        ),
    })
    .strict();

export type SaveAnswersInput = z.infer<typeof saveAnswersSchema>;

/** One locked Scope Pack version (M9-T10). `label` is the display form (`v01`); `number` is what APIs sort on. */
export const scopePackViewSchema = z
    .object({
        briefId: z.string(),
        number: z.number().int().min(1),
        label: z.string(),
        status: z.enum(["locked", "superseded"]),
        answers: z.record(z.string(), z.string()),
        scope: scopeSchema,
        checksum: z.string(),
        lockedAt: z.iso.datetime(),
        supersededAt: z.iso.datetime().nullable(),
    })
    .strict();

export const scopePackSummarySchema = z
    .object({
        number: z.number().int().min(1),
        label: z.string(),
        status: z.enum(["locked", "superseded"]),
        itemCount: z.number().int(),
        featureCount: z.number().int(),
        openQuestionCount: z.number().int(),
        checksum: z.string(),
        lockedAt: z.iso.datetime(),
        supersededAt: z.iso.datetime().nullable(),
    })
    .strict();

export const currentScopePackSchema = z
    .object({
        current: scopePackViewSchema.nullable(),
        latestNumber: z.number().int().min(0),
        nextNumber: z.number().int().min(1),
        pendingChange: z.boolean(),
    })
    .strict();
