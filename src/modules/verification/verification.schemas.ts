import { z } from "zod";
import { verification_checks } from "@modules/profile/models/client-profile.model.js";
import {
    document_statuses,
    reference_statuses,
    vetting_decisions,
    vetting_statuses,
    verification_reason_length,
} from "@modules/verification/verification.constants.js";

/**
 * Vetting API shapes (M8-T03, contract approved as N-VET-01).
 *
 * Validation covers data errors only (lengths, enums, ordering). Policy — which decision is allowed from
 * which status, what a rejection must say — lives in the service, where the answer can name the reason
 * instead of a generic 400.
 */

const reason = z
    .string()
    .trim()
    .min(
        verification_reason_length.min,
        `Write at least ${verification_reason_length.min} characters so the agency knows what to fix.`,
    )
    .max(verification_reason_length.max);

export const verificationCheckEntrySchema = z
    .object({
        key: z.enum(verification_checks),
        label: z.string(),
        state: z.union([z.literal(0), z.literal(1), z.literal(2)]),
        stateLabel: z.string(),
        by: z.string().nullable(),
        at: z.iso.datetime().nullable(),
    })
    .strict();

export const verificationReferenceSchema = z
    .object({
        name: z.string(),
        company: z.string().nullable(),
        status: z.enum(reference_statuses),
        statusLabel: z.string(),
        note: z.string().nullable(),
    })
    .strict();

export const verificationDocumentSchema = z
    .object({
        mediaId: z.string(),
        caption: z.string().nullable(),
        addedAt: z.iso.datetime(),
        /** M8-T04: `pending` until an analyst reviews it, with a reason when rejected. */
        status: z.enum(document_statuses),
        statusLabel: z.string(),
        reviewNote: z.string().nullable(),
        reviewedAt: z.iso.datetime().nullable(),
    })
    .strict();

/** The agency's own view of its application, and (M8-T05) the staff detail view. */
export const verificationApplicationSchema = z
    .object({
        id: z.string(),
        status: z.enum(vetting_statuses),
        statusLabel: z.string(),
        tier: z.enum(["listed", "verified", "proven"]),
        version: z.number().int().min(1),
        checks: z.array(verificationCheckEntrySchema),
        documents: z.array(verificationDocumentSchema),
        references: z.array(verificationReferenceSchema),
        affiliated: z.boolean().nullable(),
        affiliationNote: z.string().nullable(),
        decisionReason: z.string().nullable(),
        suspended: z.boolean(),
        reapplyEligibleAt: z.iso.datetime().nullable(),
        completedProjects: z.number().int().nullable(),
        submittedAt: z.iso.datetime().nullable(),
        decidedAt: z.iso.datetime().nullable(),
    })
    .strict();

/** Apply takes no body: everything it needs is already on the profile, the portfolio and the documents. */
export const applyForVerificationSchema = z.object({}).strict();

export const attachVerificationDocumentSchema = z
    .object({
        mediaId: z.string().trim().min(1),
        caption: z.string().trim().max(160).nullable().optional(),
    })
    .strict();

export const addVerificationReferenceSchema = z
    .object({
        name: z.string().trim().min(2).max(120),
        company: z.string().trim().max(120).nullable().optional(),
        note: z.string().trim().max(500).nullable().optional(),
    })
    .strict();

/** M8-T04: an analyst accepts or rejects one attached document, with a reason when rejecting. */
export const reviewVerificationDocumentSchema = z
    .object({
        version: z.number().int().min(1),
        mediaId: z.string().trim().min(1),
        decision: z.enum(["accept", "reject"]),
        note: z.string().trim().min(3).max(300).optional(),
    })
    .strict()
    .refine((value) => value.decision === "accept" || value.note !== undefined, {
        message: "Say why the document is not enough.",
        path: ["note"],
    });

/** M8-T04: an analyst records what a reference call concluded. */
/** The reference is addressed by its position in the URL, so the body carries only the verdict. */
export const setReferenceStatusSchema = z
    .object({
        version: z.number().int().min(1),
        status: z.enum(["verified", "unreachable"]),
        note: z.string().trim().max(500).nullable().optional(),
    })
    .strict();

export const verificationDecisionSchema = z
    .object({
        version: z.number().int().min(1),
        decision: z.enum(vetting_decisions),
        /** Required for `reject`, `more` and `suspend` (X-AUTH-03 (3)); the service enforces it. */
        reason: reason.optional(),
    })
    .strict();

export const setVerificationChecksSchema = z
    .object({
        version: z.number().int().min(1),
        checks: z
            .object({
                identity: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
                team: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
                portfolio: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
                stack: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
                refs: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
                rates: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
                review: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
            })
            .strict()
            .refine((value) => Object.keys(value).length > 0, {
                message: "Send at least one check to change.",
            }),
        affiliated: z.boolean().optional(),
        affiliationNote: z.string().trim().max(300).nullable().optional(),
    })
    .strict();

export const verificationApplicationListQuerySchema = z
    .object({
        status: z.enum(vetting_statuses).optional(),
    })
    .strict();

export type VerificationApplicationView = z.infer<typeof verificationApplicationSchema>;
export type VerificationDecisionInput = z.infer<typeof verificationDecisionSchema>;
export type SetVerificationChecksInput = z.infer<typeof setVerificationChecksSchema>;
export type AttachVerificationDocumentInput = z.infer<typeof attachVerificationDocumentSchema>;
export type AddVerificationReferenceInput = z.infer<typeof addVerificationReferenceSchema>;
export type ReviewVerificationDocumentInput = z.infer<typeof reviewVerificationDocumentSchema>;
export type SetReferenceStatusBody = z.infer<typeof setReferenceStatusSchema>;
export type SetReferenceStatusInput = SetReferenceStatusBody & { readonly index: number };
