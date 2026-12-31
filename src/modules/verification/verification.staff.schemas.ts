import { z } from "zod";
import { cursor_pagination_schema, paginationMetaSchema } from "@shared/http/pagination.js";
import {
    eligibility_keys,
    eligibility_modes,
    vetting_statuses,
    verification_note_length,
} from "@modules/verification/verification.constants.js";
import {
    verificationApplicationSchema,
    verificationCheckEntrySchema,
} from "@modules/verification/verification.schemas.js";

/**
 * Staff vetting shapes (M8-T05).
 *
 * The queue uses the same cursor paging and filters as the Review Queue, so an analyst meets one set of
 * conventions in both. Nothing here changes policy: the writes reuse the shapes M8-T03/T04 already defined.
 */

export const verificationQueueQuerySchema = cursor_pagination_schema
    .extend({
        status: z.enum(vetting_statuses).optional(),
        tier: z.enum(["listed", "verified", "proven"]).optional(),
        q: z.string().trim().min(2).max(80).optional(),
        order: z.enum(["asc", "desc"]).default("desc"),
    })
    .strict();

/** One row in the queue: enough to triage, never the whole application. */
export const verificationQueueItemSchema = z
    .object({
        id: z.string(),
        status: z.enum(vetting_statuses),
        statusLabel: z.string(),
        tier: z.enum(["listed", "verified", "proven"]),
        version: z.number().int().min(1),
        agencyName: z.string().nullable(),
        city: z.string().nullable(),
        checks: z.array(verificationCheckEntrySchema),
        completed: z.number().int().min(0),
        total: z.number().int().min(1),
        documents: z.number().int().min(0),
        references: z.number().int().min(0),
        submittedAt: z.iso.datetime().nullable(),
        decidedAt: z.iso.datetime().nullable(),
        suspended: z.boolean(),
        /** The staff member working this application; null when nobody has taken it. */
        assigneeId: z.string().nullable(),
    })
    .strict();

export const verificationQueueSchema = z
    .object({
        items: z.array(verificationQueueItemSchema),
        meta: paginationMetaSchema,
        /** Active staff an application can be assigned to (the queue's assignee picker). */
        staff: z.array(z.object({ id: z.string(), name: z.string() }).strict()),
    })
    .strict();

export const verificationSummaryCountsSchema = z
    .object({
        new: z.number().int().min(0),
        review: z.number().int().min(0),
        more: z.number().int().min(0),
        verified: z.number().int().min(0),
        rejected: z.number().int().min(0),
        suspended: z.number().int().min(0),
    })
    .strict();

export const verificationNoteSchema = z
    .object({
        id: z.string(),
        authorId: z.string(),
        text: z.string(),
        createdAt: z.iso.datetime(),
    })
    .strict();

/** Detail = the application the agency sees, plus the staff-only conversation about it. */
export const verificationDetailSchema = verificationApplicationSchema
    .extend({
        agencyUserId: z.string(),
        agencyName: z.string().nullable(),
        minimumProjectMinor: z.number().int().nullable(),
        notes: z.array(verificationNoteSchema),
        latestNote: verificationNoteSchema.nullable(),
        /** The staff member working this application; null when nobody has taken it. */
        assigneeId: z.string().nullable(),
    })
    .strict();

/** Take an application or hand it on; null clears the assignee. */
export const assignVerificationSchema = z
    .object({ assigneeId: z.string().trim().min(1).max(64).nullable() })
    .strict();

export const addVerificationNoteSchema = z
    .object({
        text: z
            .string()
            .trim()
            .min(2, "Write the note, or leave it empty.")
            .max(verification_note_length),
    })
    .strict();

export const verificationRulesSchema = z
    .object({
        rules: z.array(
            z
                .object({
                    key: z.enum(eligibility_keys),
                    mode: z.enum(eligibility_modes),
                    version: z.number().int().min(1),
                    /** `null` when the row has never been changed: the answer is the documented default. */
                    updatedAt: z.iso.datetime().nullable(),
                    isDefault: z.boolean(),
                })
                .strict(),
        ),
    })
    .strict();

export const setEligibilityRuleSchema = z
    .object({
        version: z.number().int().min(1),
        mode: z.enum(eligibility_modes),
    })
    .strict();

export type VerificationQueueQuery = z.infer<typeof verificationQueueQuerySchema>;
export type VerificationQueueItem = z.infer<typeof verificationQueueItemSchema>;
export type VerificationDetail = z.infer<typeof verificationDetailSchema>;
export type VerificationNoteView = z.infer<typeof verificationNoteSchema>;
export type SetEligibilityRuleInput = z.infer<typeof setEligibilityRuleSchema>;
