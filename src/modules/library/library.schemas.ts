import { z } from "zod";
import {
    library_alias_length,
    library_aliases_max,
    library_map_text_max,
    library_category_length,
    library_hours_max,
    library_key_pattern,
    library_name_length,
    library_note_length,
    library_versions_page_max,
    library_versions_page_size,
} from "@modules/library/library.constants.js";

/**
 * Feature Library shapes (M9-T03).
 *
 * Two rules are enforced here rather than discovered later: the key is a stable slug (an estimate refers to it,
 * so it never changes), and the PERT triple is ordered `optimistic ≤ mostLikely ≤ pessimistic` with every value
 * inside the RQ-19 ceiling. A library that allows 300 hours on an item would make the first review impossible.
 */

const alias = z.string().trim().min(library_alias_length.min).max(library_alias_length.max);
const aliases = z
    .array(alias)
    .max(library_aliases_max)
    .refine(
        (list) => new Set(list.map((entry) => entry.toLowerCase())).size === list.length,
        "List each alias once.",
    );

const hours = z.number().int().min(0).max(library_hours_max);

const featureHours = z
    .object({ optimistic: hours, mostLikely: hours, pessimistic: hours })
    .strict()
    .superRefine((value, ctx) => {
        if (value.optimistic > value.mostLikely) {
            ctx.addIssue({
                code: "custom",
                path: ["optimistic"],
                message: "The optimistic estimate cannot exceed the most likely one.",
            });
        }
        if (value.mostLikely > value.pessimistic) {
            ctx.addIssue({
                code: "custom",
                path: ["mostLikely"],
                message: "The most likely estimate cannot exceed the pessimistic one.",
            });
        }
    });

export const createLibraryFeatureSchema = z
    .object({
        key: z
            .string()
            .trim()
            .regex(
                library_key_pattern,
                "Use lowercase letters, digits and dashes (for example `invoice-export`).",
            ),
        name: z.string().trim().min(library_name_length.min).max(library_name_length.max),
        category: z
            .string()
            .trim()
            .min(library_category_length.min)
            .max(library_category_length.max),
        subcategory: z
            .string()
            .trim()
            .min(library_category_length.min)
            .max(library_category_length.max),
        specialization: z
            .string()
            .trim()
            .min(2)
            .max(library_category_length.max)
            .nullable()
            .optional(),
        hours: featureHours,
        mvp: z.boolean().optional(),
        aliases: aliases.optional(),
    })
    .strict();

/** A patch: only the fields present change, and `version` decides whether the edit is still current. */
export const updateLibraryFeatureSchema = z
    .object({
        version: z.number().int().min(1),
        name: z
            .string()
            .trim()
            .min(library_name_length.min)
            .max(library_name_length.max)
            .optional(),
        category: z
            .string()
            .trim()
            .min(library_category_length.min)
            .max(library_category_length.max)
            .optional(),
        subcategory: z
            .string()
            .trim()
            .min(library_category_length.min)
            .max(library_category_length.max)
            .optional(),
        specialization: z.string().trim().max(library_category_length.max).nullable().optional(),
        hours: featureHours.optional(),
        mvp: z.boolean().optional(),
        aliases: aliases.optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
        const touched = [
            value.name,
            value.category,
            value.subcategory,
            value.specialization,
            value.hours,
            value.mvp,
            value.aliases,
        ];
        if (touched.every((entry) => entry === undefined)) {
            ctx.addIssue({
                code: "custom",
                path: ["name"],
                message: "Change something, or cancel.",
            });
        }
    });

export const removeLibraryFeatureSchema = z.object({ version: z.number().int().min(1) }).strict();

export const publishLibrarySchema = z
    .object({
        note: z
            .string()
            .trim()
            .min(library_note_length.min)
            .max(library_note_length.max)
            .optional(),
    })
    .strict();

export const libraryVersionsQuerySchema = z
    .object({
        limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(library_versions_page_max)
            .default(library_versions_page_size),
    })
    .strict();

export const libraryFeatureSchema = z
    .object({
        key: z.string(),
        name: z.string(),
        category: z.string(),
        subcategory: z.string(),
        specialization: z.string().nullable(),
        hours: z.object({
            optimistic: z.number().int(),
            mostLikely: z.number().int(),
            pessimistic: z.number().int(),
        }),
        mvp: z.boolean(),
        aliases: z.array(z.string()),
        version: z.number().int().min(1),
        updatedAt: z.iso.datetime(),
    })
    .strict();

export const libraryVersionEntrySchema = z
    .object({
        version: z.number().int().min(1),
        itemCount: z.number().int().min(0),
        checksum: z.string(),
        note: z.string().nullable(),
        publishedAt: z.iso.datetime(),
        publishedBy: z.string(),
    })
    .strict();

export const libraryVersionDetailSchema = libraryVersionEntrySchema
    .extend({ features: z.array(libraryFeatureSchema.omit({ version: true, updatedAt: true })) })
    .strict();

export const librarySnapshotSchema = z
    .object({
        draft: z
            .object({
                features: z.array(libraryFeatureSchema),
                checksum: z.string(),
                hasUnpublishedChanges: z.boolean(),
            })
            .strict(),
        published: libraryVersionEntrySchema.nullable(),
        categories: z.array(z.string()),
    })
    .strict();

export type CreateLibraryFeatureInput = z.infer<typeof createLibraryFeatureSchema>;
export type UpdateLibraryFeatureInput = z.infer<typeof updateLibraryFeatureSchema>;
export type RemoveLibraryFeatureInput = z.infer<typeof removeLibraryFeatureSchema>;
export type PublishLibraryInput = z.infer<typeof publishLibrarySchema>;
export type LibraryVersionsQuery = z.infer<typeof libraryVersionsQuerySchema>;

/* ------------------------- brief → library mapping (N-MAP-01) ------------------------- */

export const mapBriefSchema = z
    .object({ text: z.string().trim().min(3).max(library_map_text_max) })
    .strict();
export type MapBriefInput = z.infer<typeof mapBriefSchema>;

export const mapBriefResponseSchema = z
    .object({
        libraryVersion: z.number().int().min(1),
        matches: z.array(
            z
                .object({
                    key: z.string(),
                    name: z.string(),
                    /** `strong`: a name or alias appears in the text. `weak`: only the category does. */
                    strength: z.enum(["strong", "weak"]),
                    via: z.enum(["name", "alias", "category"]),
                    term: z.string(),
                })
                .strict(),
        ),
        strong: z.number().int(),
        weak: z.number().int(),
    })
    .strict();
