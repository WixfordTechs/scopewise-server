import { z } from "zod";

/**
 * Admin global-search contract (M4-T05 skeleton).
 *
 * Only entity types whose collections already exist are searchable: staff
 * members and customer accounts. Leads, review requests, agency
 * applications, marketplace projects and change requests have no collection
 * yet (M5/M8/M9/M10 are blocked), so they are never searched and never
 * invented here.
 *
 * Visibility is decided before any result is built, by the section registry in
 * `search.sections.ts`: today the staff section needs the `staff` or `settings`
 * permission and the customer section needs `audit` (the only approved
 * customer-data read surface, AUDIT-08). A caller without a section's permission
 * gets no section at all — not even a count — so unauthorized metadata cannot leak
 * through search. The registry makes `audience` mandatory per section, so a new
 * entity type cannot be exposed by omission.
 */

export const search_query_max_length = 80;
export const search_results_limit = 8;

export const searchQuerySchema = z
    .object({
        q: z.string().trim().min(2, "q must be at least 2 characters").max(search_query_max_length),
    })
    .strict();

export const searchEntrySchema = z.object({
    kind: z.enum(["staff", "user"]),
    id: z.string(),
    title: z.string(),
    subtitle: z.string(),
    href: z.string(),
});

export const searchResponseSchema = z.object({
    viewer: z.object({
        id: z.string(),
        name: z.string().nullable(),
        role: z.string(),
    }),
    query: z.string(),
    entries: z.array(searchEntrySchema),
    /** Entity types that will become searchable in a later milestone. */
    pendingKinds: z.array(z.string()),
});

export type SearchResponse = z.infer<typeof searchResponseSchema>;
export type SearchEntry = z.infer<typeof searchEntrySchema>;
