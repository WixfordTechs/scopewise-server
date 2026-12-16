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
