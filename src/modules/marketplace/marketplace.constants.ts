/**
 * Marketplace moderation vocabulary (P6, proposal M-01…M-08, approved 2026-12-16).
 *
 * Staff reach a small, deliberate part of these state machines: hold/release/remove on a project, hide/restore/
 * remove on a bid, and resolve on a flag. The remaining statuses are set by the client and bid flows that come later.
 */
export const project_statuses = ["draft", "published", "held", "removed", "closed"] as const;
export type ProjectStatus = (typeof project_statuses)[number];

/** P10 J-06: the milestone plan the hired agency proposes and the client accepts once. */
export const plan_statuses = ["none", "proposed", "accepted"] as const;
export type PlanStatus = (typeof plan_statuses)[number];

export const bid_statuses = [
    "submitted",
    "shortlisted",
    "won",
    "rejected",
    "withdrawn",
    "hidden",
    "removed",
] as const;
export type BidStatus = (typeof bid_statuses)[number];

/** A bid in one of these can be hidden by staff. A won bid is a dispute matter (P7), a removed bid is final. */
export const hideable_bid_statuses: readonly BidStatus[] = ["submitted", "shortlisted"];

/** M-02: the fixed reasons offered when a bid is hidden. */
export const hide_reasons = [
    "Contact details in the bid",
    "Price far below the scope (possible bait)",
    "Copied from another bid",
    "Agency not eligible for this project",
    "Other",
] as const;
export type HideReason = (typeof hide_reasons)[number];

/**
 * Bid rules (owner answers D1-D4, 2026-12-17; to be recorded as a row for M11-T01).
 *
 * - A price more than 30 % away from the client's budget needs a written reason; it is never refused.
 * - A bid is valid for 7 to 30 days, 14 by default, and stops being live early if its project closes.
 * - A bid outlines 1 to 8 milestones whose shares add up to exactly 100 %.
 * - A bid can be revised or withdrawn until the client hires; revising a shortlisted bid tells the client.
 */
export const bid_rules = {
    deviationLimitBps: 3000,
    deviationReasonLength: { min: 10, max: 500 },
    validDays: { min: 7, max: 30, default: 14 },
    milestones: { min: 1, max: 8 },
} as const;

/** The most bids the comparison reads for one project; the screen says when there are more (M11-T04). */
export const compare_limit = 100;

/** The most bids a client can hold on the shortlist at once (M11-T05). */
export const shortlist_limit = 3;

export const flag_kinds = ["contact", "price", "duplicate"] as const;
export type FlagKind = (typeof flag_kinds)[number];
export const flag_severities = ["red", "amber"] as const;
export type FlagSeverity = (typeof flag_severities)[number];
export const flag_actions = ["dismiss", "warn", "suspend"] as const;
export type FlagAction = (typeof flag_actions)[number];

export const campaign_statuses = ["pending", "active", "rejected", "stopped"] as const;
export type CampaignStatus = (typeof campaign_statuses)[number];

/** Rows per list in a snapshot; the screen says when there are more. */
export const snapshot_limit = 200;
