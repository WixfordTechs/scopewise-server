/**
 * Agency vetting constants (M8, X-AUTH-03 + N-VET-01).
 *
 * Two kinds of number live here on purpose, and the difference matters:
 *
 * - **Decision values** (statuses, decisions, outcomes) come from the owner's approved rows and may not be
 *   changed by code.
 * - **Config values** are the numbers X-AUTH-03 note (6) and N-VET-01 Q8 leave to configuration: the Proven
 *   threshold, the reapply window, the caps. They are named exports so a test can change one and see the
 *   outcome change, and so no service ever carries a literal `3` or `90`.
 */

/** X-AUTH-03 (3): the five application statuses. There is no sixth — `suspend` is a flag (N-VET-01 Q4). */
export const vetting_statuses = ["new", "review", "more", "rejected", "verified"] as const;
export type VettingStatus = (typeof vetting_statuses)[number];

/** The one wording of each status, shared by the agency view, the staff queue and global search. */
export const vetting_status_labels: Readonly<Record<VettingStatus, string>> = {
    new: "Applied",
    review: "In review",
    more: "More information needed",
    rejected: "Not approved",
    verified: "Verified",
};

export const vettingStatusLabel = (status: VettingStatus): string => vetting_status_labels[status];

/** X-AUTH-03 (3): the four staff decisions. */
export const vetting_decisions = ["approve", "reject", "more", "suspend"] as const;
export type VettingDecision = (typeof vetting_decisions)[number];

/** Statuses in which an agency has an application in flight (N-VET-01 Q2: at most one per agency). */
export const open_vetting_statuses = ["new", "review", "more"] as const;
export type OpenVettingStatus = (typeof open_vetting_statuses)[number];

/**
 * A document's own review state (M8-T04). The agency attaches it; an analyst accepts or rejects it with a
 * reason, so "the file is there" and "the file proves the check" stay two different facts.
 */
export const document_statuses = ["pending", "accepted", "rejected"] as const;
export type DocumentStatus = (typeof document_statuses)[number];

/** A client reference on the application; staff verify it and log calls against it (M8-T04/T05). */
export const reference_statuses = ["pending", "verified", "unreachable"] as const;
export type ReferenceStatus = (typeof reference_statuses)[number];

/**
 * X-AUTH-03 (1) calls the references check "two past clients", so `refs` cannot pass on a single call. It
 * lives here because it is the same kind of value as the rest: config, never a literal in a service.
 */
export const verification_min_verified_references = 2;

/**
 * X-AUTH-03 (4): the six eligibility rules staff set per key, plus the default. The keys are the prototype's
 * own (`fit`, `stack`, `budget`, `capacity`, `tz`, `domain`), so the admin rules tab and the server agree.
 */
export const eligibility_keys = ["fit", "stack", "budget", "capacity", "tz", "domain"] as const;
export type EligibilityKey = (typeof eligibility_keys)[number];

export const eligibility_modes = ["block", "warn", "off"] as const;
export type EligibilityMode = (typeof eligibility_modes)[number];

/** X-AUTH-03 (4): "block/warn/off … default warn". */
export const eligibility_default_mode: EligibilityMode = "warn";

/** X-AUTH-03 note (6): 3 today, and changeable without a new decision row. */
export const proven_min_completed_projects = 3;

/** X-AUTH-03 (3) / note (6): 90 days before a rejected agency may apply again. */
export const reapply_after_days = 90;

/** N-VET-01 Q8: caps, also configuration. */
export const verification_document_limit = 10;
export const verification_reference_limit = 5;
export const verification_note_length = 1_000;

/** N-VET-01 Q9: references required before an agency may apply. */
export const verification_min_references = 2;

/** The audit metadata pulls the reason in, so the bounds are shared by every decision. */
export const verification_reason_length = { min: 5, max: 500 } as const;

export const reapply_window_ms = reapply_after_days * 86_400_000;
