import {
    verification_checks,
    type verification_statuses,
    type VerificationCheckKey,
    type VerificationCheckState,
    type VerificationReadModel,
} from "@modules/profile/models/client-profile.model.js";

/**
 * The verification read model (M7-T07).
 *
 * Writes belong to vetting (M8) and staff decisions, so nothing here changes a check. What it does is
 * give every reader — the customer's own Settings page, a marketplace card, and later the admin vetting
 * drawer — one vocabulary for the same seven checks, instead of each surface inventing labels.
 *
 * The labels are the prototype's own (web `ProfilePage`), which map 1:1 onto the admin vetting keys
 * (`agency-vetting/types.ts`): that mapping is the reason a check cannot exist in one place and not the
 * other. `applied` is *not* a check — it is `submittedAt`, because "Applied" is a moment, not a state.
 */

export const verification_check_labels: Readonly<Record<VerificationCheckKey, string>> = {
    identity: "Business identity",
    team: "Team info",
    portfolio: "Portfolio",
    stack: "Stack & domain",
    refs: "Client references",
    rates: "Rates",
    review: "Platform review",
};

/** `0` not checked · `1` passed · `2` submitted and awaiting review (admin prototype values). */
export const check_state_labels: Readonly<Record<VerificationCheckState, string>> = {
    0: "Not started",
    1: "Complete",
    2: "In review",
};

export const verification_status_labels: Readonly<Record<string, string>> = {
    not_started: "Not started",
    submitted: "Submitted",
    in_review: "In review",
    verified: "Verified",
    rejected: "Not approved",
    more_info: "More information needed",
};

export interface VerificationCheckView {
    readonly key: VerificationCheckKey;
    readonly label: string;
    readonly state: VerificationCheckState;
    readonly stateLabel: string;
}

export interface VerificationSummary {
    readonly status: VerificationStatusView;
    readonly statusLabel: string;
    readonly tier: "listed" | "verified" | "proven";
    readonly checks: readonly VerificationCheckView[];
    readonly completed: number;
    readonly total: number;
    /** Checks that are not passed yet, in prototype order — the UI shows them as the to-do list. */
    readonly pending: readonly VerificationCheckView[];
    /** The one thing to do next, or `null` when nothing is outstanding. */
    readonly nextStep: VerificationCheckView | null;
    readonly submittedAt: string | null;
    readonly reviewedAt: string | null;
    /** M8 (N-VET-01): what the decision said, and whether the agency may apply again yet. */
    readonly applicationId: string | null;
    readonly decisionReason: string | null;
    readonly reapplyEligibleAt: string | null;
    readonly suspended: boolean;
}

export type VerificationStatusView = (typeof verification_statuses)[number];

/** The default an account has before any profile exists: nothing checked, nothing claimed. */
export const emptyVerification: VerificationReadModel = {
    status: "not_started",
    tier: "listed",
    checks: Object.fromEntries(verification_checks.map((key) => [key, 0])) as Record<
        VerificationCheckKey,
        VerificationCheckState
    >,
};

/**
 * Builds the summary.
 *
 * `nextStep` is a pure ordering statement (first check that is not passed), not a policy: which checks
 * must pass before a tier changes is M8's decision, and this model never claims otherwise.
 */
export const toVerificationSummary = (verification: VerificationReadModel): VerificationSummary => {
    const checks: VerificationCheckView[] = verification_checks.map((key) => {
        const state = verification.checks[key] ?? 0;
        return {
            key,
            label: verification_check_labels[key],
            state,
            stateLabel: check_state_labels[state],
        };
    });
    const pending = checks.filter((check) => check.state !== 1);

    return {
        status: verification.status,
        statusLabel: verification_status_labels[verification.status] ?? verification.status,
        tier: verification.tier,
        checks,
        completed: checks.length - pending.length,
        total: checks.length,
        pending,
        nextStep: pending[0] ?? null,
        submittedAt: verification.submittedAt?.toISOString() ?? null,
        reviewedAt: verification.reviewedAt?.toISOString() ?? null,
        applicationId: verification.applicationId?.toString() ?? null,
        decisionReason: verification.decisionReason ?? null,
        reapplyEligibleAt: verification.reapplyEligibleAt?.toISOString() ?? null,
        suspended: verification.suspended ?? false,
    };
};
