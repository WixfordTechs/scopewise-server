/**
 * Feature Library limits (M9-T03).
 *
 * These are bounds, not policy: the hour ceiling is the one RQ-19 already put on a single item on a review, the
 * key and name lengths keep a published version readable, and the page size keeps a version list small enough to
 * scan. The numbers live here so the schema, the service and the OpenAPI answer say the same thing.
 */

/** RQ-19: a single item never exceeds 200 hours, in the library or on a review. */
export const library_hours_max = 200;

export const library_key_pattern = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const library_name_length = { min: 2, max: 120 };
export const library_category_length = { min: 2, max: 60 };
export const library_note_length = { min: 0, max: 500 };

/** Enough history to scan; a version list is a changelog, not an export. */
export const library_versions_page_size = 20;
export const library_versions_page_max = 100;

/**
 * The category tree is Category > Subcategory > Specialization (N-PROF-01 Q4). A feature carries the first two
 * and, when it is genuinely specialized, the third.
 */
export const library_feature_fields = ["optimistic", "mostLikely", "pessimistic"] as const;
export type LibraryHourField = (typeof library_feature_fields)[number];

/**
 * Aliases are the staff-maintained words a brief might use for a feature, in English, Bangla or Banglish
 * (N-MAP-01). They are plain phrases, never patterns, and they are part of the published version so a brief
 * mapped last month can be explained with the aliases that were live then.
 */
export const library_alias_length = { min: 2, max: 60 };
export const library_aliases_max = 12;
export const library_map_text_max = 5000;
