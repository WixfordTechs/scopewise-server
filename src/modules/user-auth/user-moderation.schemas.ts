import { z } from "zod";
import { user_statuses } from "@modules/user-auth/constants/user-auth.constants.js";
import { cursor_pagination_schema, paginationMetaSchema } from "@shared/http/pagination.js";

/**
 * Staff-facing customer account management (M6-T08, M4-T13, N-ADM-01).
 *
 * Find an account, look at it, suspend or reinstate it with a reason, or erase it with a reason
 * (DS-11, approved 2026-12-15). Every reason is written to the audit log, so AUDIT-11 requires the
 * admin form to warn staff never to paste client personal data into it.
 */

const reason = z
    .string()
    .trim()
    .min(5, "Give a reason of at least 5 characters.")
    .max(500, "Keep the reason under 500 characters.");

/** The customer as staff may see it. Email is included: staff cannot help an account they cannot identify. */
export const staffCustomerSchema = z
    .object({
        id: z.string(),
        email: z.string(),
        name: z.string(),
        status: z.enum(user_statuses),
        roles: z.array(z.string()),
        emailVerified: z.boolean(),
        createdAt: z.iso.datetime(),
        lastLoginAt: z.iso.datetime().nullable(),
        suspendedAt: z.iso.datetime().nullable(),
        suspensionReason: z.string().nullable(),
        /** N-ADM-01 + DS-11: a scheduled deletion is visible long before the erase is built. */
        deletionScheduledAt: z.iso.datetime().nullable(),
    })
    .strict();

export const staffCustomerListSchema = z.object({
    viewer: z.object({ id: z.string(), name: z.string().nullable(), role: z.string() }),
    items: z.array(staffCustomerSchema),
    meta: paginationMetaSchema,
});

/** Filters stay index-friendly and never search free text inside PII other than the email prefix. */
export const staffCustomerQuerySchema = cursor_pagination_schema
    .extend({
        status: z.enum(user_statuses).optional(),
        role: z.enum(["client", "agency"]).optional(),
        q: z.string().trim().min(2).max(80).optional(),
        order: z.enum(["asc", "desc"]).default("asc"),
    })
    .strict();

export const suspendCustomerSchema = z.object({ reason }).strict();
export const reinstateCustomerSchema = z.object({ reason }).strict();
/** DS-11: staff-initiated erasure is immediate, keeps anonymised briefs and content, and is audited. */
export const deleteCustomerSchema = z.object({ reason }).strict();

export type StaffCustomer = z.infer<typeof staffCustomerSchema>;
export type StaffCustomerList = z.infer<typeof staffCustomerListSchema>;
export type StaffCustomerQuery = z.infer<typeof staffCustomerQuerySchema>;
export type SuspendCustomerInput = z.infer<typeof suspendCustomerSchema>;
export type ReinstateCustomerInput = z.infer<typeof reinstateCustomerSchema>;
export type DeleteCustomerInput = z.infer<typeof deleteCustomerSchema>;
