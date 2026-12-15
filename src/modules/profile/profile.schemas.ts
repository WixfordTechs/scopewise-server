import { z } from "zod";
import {
    client_budget_bands,
    verification_checks,
    verification_statuses,
} from "@modules/profile/models/client-profile.model.js";

/**
 * Client marketplace profile API shape (M7-T02, N-PROF-01).
 *
 * Validation only covers what is a data error (lengths, enums, ordering). Business policy lives in the
 * service: contact data is refused by the filter, not by a regex in the schema, so the message can say
 * which field and why.
 */

const text = (max: number, label: string) =>
    z.string().trim().min(1, `${label} is required.`).max(max);
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();

export const verificationReadSchema = z
    .object({
        status: z.enum(verification_statuses),
        tier: z.enum(["listed", "verified", "proven"]),
        checks: z.record(
            z.enum(verification_checks),
            z.union([z.literal(0), z.literal(1), z.literal(2)]),
        ),
        submittedAt: z.iso.datetime().nullable(),
        reviewedAt: z.iso.datetime().nullable(),
    })
    .strict();

export const clientProfileSchema = z
    .object({
        id: z.string(),
        version: z.number().int().min(1),
        displayName: z.string(),
        company: z.string().nullable(),
        country: z.string().nullable(),
        city: z.string().nullable(),
        timezone: z.string().nullable(),
        bio: z.string().nullable(),
        /** Staff-only (N-PROF-01 Q1). Kept out of `clientProfilePublicSchema` on purpose. */
        typicalBudgetBand: z.enum(client_budget_bands).nullable(),
        verification: verificationReadSchema,
        completeness: z.number().int().min(0).max(100),
        createdAt: z.iso.datetime(),
        updatedAt: z.iso.datetime(),
    })
    .strict();

/**
 * What anyone but the owner and staff may see (M7-T11/M10 will render this): no budget band, no email,
 * no verification internals beyond the public badge.
 */
export const clientProfilePublicSchema = z
    .object({
        displayName: z.string(),
        company: z.string().nullable(),
        country: z.string().nullable(),
        city: z.string().nullable(),
        bio: z.string().nullable(),
        verification: z.object({
            status: z.enum(verification_statuses),
            tier: z.enum(["listed", "verified", "proven"]),
        }),
    })
    .strict();

/**
 * Every field is optional: the client sends what they changed. `null` clears a field.
 * `version` is required once a profile exists, so two devices cannot overwrite each other.
 */
export const updateClientProfileSchema = z
    .object({
        version: z.number().int().min(1).optional(),
        displayName: text(120, "A display name").optional(),
        company: optionalText(120),
        country: optionalText(64),
        city: optionalText(64),
        timezone: optionalText(64),
        bio: optionalText(600),
        typicalBudgetBand: z.enum(client_budget_bands).nullable().optional(),
    })
    .strict()
    .refine((value) => Object.keys(value).some((key) => key !== "version"), {
        message: "Send at least one field to change.",
    });

export type ClientProfileView = z.infer<typeof clientProfileSchema>;
export type ClientProfilePublic = z.infer<typeof clientProfilePublicSchema>;
export type UpdateClientProfileInput = z.infer<typeof updateClientProfileSchema>;
