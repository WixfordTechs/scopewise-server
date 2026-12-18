import {
    eligibility_default_mode,
    eligibility_keys,
    type EligibilityKey,
    type EligibilityMode,
} from "@modules/verification/verification.constants.js";

/**
 * Eligibility rules (M8-T06), as a pure function so it can be reasoned about and tested.
 *
 * What X-AUTH-03 actually says:
 * - (2) **Listed** = cannot bid; **Verified** = may bid and be paid out; **Proven** = Verified plus references
 *   and completed projects. So the tier is a gate, not a suggestion.
 * - (4) the six rules (fit, stack, budget, capacity, timezone, domain) are set **per rule** by staff as
 *   `block`, `warn` or `off`, default `warn`, versioned and audited.
 *
 * What this file will not do is invent the meaning of a missing signal. A marketplace screen that has not been
 * built yet cannot tell us whether the budget matches, so an absent signal becomes a **warning** — never a
 * silent pass (which would let a blocked agency through) and never a block (which would punish an agency for a
 * number nobody measured). `unknown` exists exactly to make that visible in the response.
 *
 * Affiliation is deliberately a warning only: X-AUTH-03 records that affiliation is collected and reviewed, not
 * that it disqualifies. The evaluator says so instead of guessing a policy.
 */

export const eligibility_outcomes = ["allowed", "warned", "blocked", "skipped"] as const;
export type EligibilityOutcome = (typeof eligibility_outcomes)[number];

export interface EligibilitySignal {
    /** `true` when the agency satisfies the rule, `false` when it does not, absent when nobody measured it. */
    readonly satisfied?: boolean;
}

export interface EligibilityInput {
    readonly tier: "listed" | "verified" | "proven";
    readonly suspended: boolean;
    /** `null` when the application never recorded one. */
    readonly affiliated: boolean | null;
    readonly rules: Readonly<Record<EligibilityKey, EligibilityMode>>;
    readonly signals: Partial<Record<EligibilityKey, EligibilitySignal>>;
}

export interface EligibilityFinding {
    readonly key: EligibilityKey | "tier" | "affiliation";
    readonly mode: EligibilityMode | "gate";
    readonly outcome: EligibilityOutcome;
    readonly reason: string;
}

export interface EligibilityDecision {
    /** `true` only when nothing blocked: a warning is a decision the buyer/staff can still make. */
    readonly allowed: boolean;
    readonly canBid: boolean;
    readonly canBePaidOut: boolean;
    readonly findings: readonly EligibilityFinding[];
    readonly blocks: readonly EligibilityFinding[];
    readonly warnings: readonly EligibilityFinding[];
}

export const defaultRules = (): Readonly<Record<EligibilityKey, EligibilityMode>> =>
    Object.fromEntries(eligibility_keys.map((key) => [key, eligibility_default_mode])) as Record<
        EligibilityKey,
        EligibilityMode
    >;

/**
 * One rule against one signal.
 *
 * `off` removes the rule entirely (`skipped`) rather than reporting it as satisfied — an operator who turned a
 * rule off should see that it was not applied, not a green tick that implies it was.
 */
export const evaluateRule = (
    key: EligibilityKey,
    mode: EligibilityMode,
    signal: EligibilitySignal | undefined,
): EligibilityFinding => {
    const label = ruleLabels[key];
    if (mode === "off") {
        return {
            key,
            mode,
            outcome: "skipped",
            reason: `${label} is switched off for this marketplace.`,
        };
    }
    if (signal?.satisfied === undefined) {
        return {
            key,
            mode,
            outcome: "warned",
            reason: `${label} has not been measured yet, so it cannot be checked.`,
        };
    }
    if (signal.satisfied) {
        return {
            key,
            mode,
            outcome: mode === "block" ? "allowed" : "allowed",
            reason: `${label} matches.`,
        };
    }
    return {
        key,
        mode,
        outcome: mode === "block" ? "blocked" : "warned",
        reason:
            mode === "block"
                ? `${label} does not match, and staff have made this rule blocking.`
                : `${label} does not match; the agency is still shown, with a warning.`,
    };
};

/** The whole decision: tier gate, then affiliation, then the six rules. */
export const evaluateEligibility = (input: EligibilityInput): EligibilityDecision => {
    const findings: EligibilityFinding[] = [];

    if (input.suspended) {
        findings.push({
            key: "tier",
            mode: "gate",
            outcome: "blocked",
            reason: "Verification is suspended, so the agency cannot bid until staff clear it.",
        });
    } else if (input.tier === "listed") {
        findings.push({
            key: "tier",
            mode: "gate",
            outcome: "blocked",
            reason: "A Listed agency has not been verified yet, so it cannot bid (X-AUTH-03 (2)).",
        });
    } else {
        findings.push({
            key: "tier",
            mode: "gate",
            outcome: "allowed",
            reason:
                input.tier === "proven"
                    ? "Proven: verified, with references and completed projects."
                    : "Verified: may bid and be paid out.",
        });
    }

    if (input.affiliated === true) {
        findings.push({
            key: "affiliation",
            mode: "warn",
            outcome: "warned",
            reason: "Affiliated with another agency; staff review this before work is awarded.",
        });
    }

    for (const key of eligibility_keys) {
        const mode = input.rules[key] ?? eligibility_default_mode;
        findings.push(evaluateRule(key, mode, input.signals[key]));
    }

    const blocks = findings.filter((finding) => finding.outcome === "blocked");
    const warnings = findings.filter((finding) => finding.outcome === "warned");
    const canBid = blocks.length === 0;

    return {
        allowed: canBid,
        canBid,
        // X-AUTH-03 (2): payouts need Verified or better, independent of the marketplace rules.
        canBePaidOut: input.tier !== "listed" && !input.suspended,
        findings,
        blocks,
        warnings,
    };
};

const ruleLabels: Readonly<Record<EligibilityKey, string>> = {
    fit: "Fit score",
    stack: "Stack match",
    budget: "Budget band",
    capacity: "Capacity",
    tz: "Timezone overlap",
    domain: "Domain experience",
};
