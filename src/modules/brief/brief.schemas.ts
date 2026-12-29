import { z } from "zod";
import { cursor_pagination_schema } from "@shared/http/pagination.js";
import {
    brief_languages,
    brief_max_chars,
    brief_min_words,
} from "@modules/brief/brief.constants.js";

/**
 * Brief validation (M9-T06): the quick-estimate limits, enforced on the server rather than trusting the screen.
 *
 * A brief is counted the same way the web app counts it — words are whitespace-separated tokens — so the button
 * that enables in the browser and the rule the server applies cannot disagree.
 */

export const briefTextSchema = z
    .string()
    .trim()
    .min(1, "Write a few words about what you need.")
    .max(brief_max_chars, `Keep the brief under ${brief_max_chars} characters.`)
    .superRefine((value, ctx) => {
        const words = value.split(/\s+/).filter(Boolean).length;
        if (words < brief_min_words) {
            ctx.addIssue({
                code: "custom",
                message: `A brief needs at least ${brief_min_words} words so an estimate can be useful.`,
            });
        }
    });

export const createBriefSchema = z
    .object({
        text: briefTextSchema,
        /** Optional; the server detects Bangla script when it is absent. */
        language: z.enum(brief_languages).optional(),
    })
    .strict();

export const updateBriefSchema = z
    .object({
        version: z.number().int().min(1),
        text: briefTextSchema,
    })
    .strict();

export const submitBriefSchema = z
    .object({
        version: z.number().int().min(1),
    })
    .strict();

export const briefSchema = z
    .object({
        id: z.string(),
        text: z.string(),
        language: z.enum(brief_languages),
        status: z.enum(["draft", "submitted"]),
        wordCount: z.number().int().min(0),
        charCount: z.number().int().min(0),
        version: z.number().int().min(1),
        submittedAt: z.iso.datetime().nullable(),
        /** DS-11: drafts are deleted after 12 months; null once submitted. */
        purgeAfter: z.iso.datetime().nullable(),
        createdAt: z.iso.datetime(),
        updatedAt: z.iso.datetime(),
    })
    .strict();

/** Cursor paging for a customer's brief list (N-DATA-01b): newest first, 20 by default, 100 at most. */
export const briefListQuerySchema = cursor_pagination_schema;

export type BriefListQuery = z.infer<typeof briefListQuerySchema>;
export type CreateBriefInput = z.infer<typeof createBriefSchema>;
export type UpdateBriefInput = z.infer<typeof updateBriefSchema>;
export type SubmitBriefInput = z.infer<typeof submitBriefSchema>;
