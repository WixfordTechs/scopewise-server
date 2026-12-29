/**
 * Brief intake constants (M9-T06).
 *
 * The brief limits are the prototype's, not new policy: the quick-estimate brief is **at least three words and
 * at most 600 characters** (EST-01, `BriefStep.tsx`), and the language is one of the two the product supports.
 * The retention window is the owner's answer in **DS-11**: an abandoned draft is deleted after **12 months**,
 * and a submitted brief is kept (anonymised) when the client erases their account.
 */

export const brief_min_words = 3;
export const brief_max_chars = 600;

export const brief_languages = ["en", "bn"] as const;
export type BriefLanguage = (typeof brief_languages)[number];

export const brief_statuses = ["draft", "submitted"] as const;
export type BriefStatus = (typeof brief_statuses)[number];

/** DS-11: abandoned project drafts are deleted after 12 months. Configuration, not policy, so it can change. */
export const brief_draft_retention_days = 365;

/** Hard stop for a customer's open drafts, so one account cannot fill the collection. */
export const brief_max_open_drafts = 20;

/** Expired drafts deleted per transaction/pass by the retention sweep, so a backlog cannot spike memory. */
export const brief_purge_batch_size = 100;
