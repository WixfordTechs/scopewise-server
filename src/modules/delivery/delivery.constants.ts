/** Delivery operations vocabulary (P7, proposal D-01…D-13, approved 2026-12-16 as N-DEL-02). */
export const milestone_states = [
    /** In an agreed plan but not started: the previous milestone is not approved yet (P10 J-06). */
    "planned",
    "in_progress",
    "submitted",
    "approved",
    "changes_requested",
    /** The project was cancelled before this milestone started; nothing was held for it (D6, R4-05). */
    "cancelled",
] as const;
export type MilestoneState = (typeof milestone_states)[number];
/** Non-monetary label a dispute decision leaves on a milestone. Money is P8's. */
export const milestone_results = ["refunded", "split"] as const;

export const change_statuses = ["awaiting", "approved", "rejected"] as const;
export type ChangeStatus = (typeof change_statuses)[number];
export const parties = ["client", "agency"] as const;
export type Party = (typeof parties)[number];

/**
 * The agreement ladder of one version (DEL-01, R4-02). Every step is a recorded fact, so the stage is derived and
 * never stored: `reviewed` needs both sides to have opened the version, `signed` one acceptance,
 * `acknowledged` both acceptances of the same version, and `locked` the freeze that a funding step waits for.
 */
export const agreement_stages = [
    "required",
    "draft",
    "reviewed",
    "signed",
    "acknowledged",
    "locked",
] as const;
export type AgreementStage = (typeof agreement_stages)[number];

/** D-02: one nudge per request per 24 hours. */
export const nudge_cooldown_ms = 24 * 60 * 60 * 1000;
/** D6: how many times a client may send one milestone back, counted across the milestone's whole life. */
export const milestone_revision_limit = 2;
/** D6: how many links one submission may carry; files join in R5. */
export const milestone_delivery_links_max = 5;
/** D-08: target decision time. Shown, never enforced. */
export const dispute_target_days = 7;

export const dispute_statuses = ["open", "info", "resolved"] as const;
export type DisputeStatus = (typeof dispute_statuses)[number];
export const decision_kinds = ["release", "refund", "split"] as const;
export type DecisionKind = (typeof decision_kinds)[number];
/** D-06: the agency's share of a split, whole percent. */
export const split_min = 5;
export const split_max = 95;

export const review_statuses = ["pending", "published", "hidden", "removed"] as const;
export type ReviewStatus = (typeof review_statuses)[number];

/** R4-04: a project's own backlog. The kickoff checklist is the five tasks written when the agreement locks. */
export const task_statuses = ["todo", "doing", "done"] as const;
export type TaskStatus = (typeof task_statuses)[number];
export const task_kinds = ["task", "kickoff"] as const;
export type TaskKind = (typeof task_kinds)[number];

/** The five things the two sides settle before work starts (R4-04, draft §6). */
export const kickoff_checklist = [
    "Kickoff call",
    "Access and accounts",
    "Tooling",
    "First backlog review",
    "Communication rhythm",
] as const;

/** How many tasks one project may hold; a guard against a runaway import, not a product rule. */
export const project_tasks_max = 500;
