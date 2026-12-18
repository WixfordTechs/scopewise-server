/**
 * Estimation engine coefficients (M9-T05).
 *
 * These are **parity values**: they are the constants the shipped web engine
 * (`scopewise-web/src/features/quick-estimate/lib/estimate-engine.ts`) has been using, ported so the server
 * computes the same hours for the same input. They are not new policy — the web file itself says they are
 * "illustrative product-design values, not approved commercial rules", so they are collected here (instead of
 * being scattered through the code) and confirmed by the owner as launch values on 2026-12-16 (**N-EST-02**).
 *
 * Money is not computed here: the engine returns hours, roles, weeks and confidence. Hours become money in
 * `estimate.pricing.ts` under the owner-approved rounding rule (N-RATE-01) and a published rate card.
 */

export const estimate_coefficients = {
    /** Applied to both ends of the hour range. */
    overhead: 1.3,
    /** Upper range = expected + 1.04 × standard deviation (the prototype's ~85th percentile). */
    sigma_upper: 1.04,
    risk: {
        base: 1.15,
        per_open_question: 0.05,
        unknown_api: 0.08,
    },
    /** Role split of the non-mobile hours. */
    roles: {
        ux: 0.12,
        fe: 0.36,
        be: 0.52,
        qa_of_total: 0.18,
        pm_of_total: 0.12,
    },
    timeline: {
        low_hours_per_week: 55,
        high_hours_per_week: 45,
        min_low_weeks: 6,
        min_gap_weeks: 2,
    },
    /** N-AI-01 (approved 2026-12-14): 75+ shows a range, 50–74 goes to an analyst, below 50 shows no number. */
    confidence: {
        range_min: 75,
        analyst_min: 50,
        deductions: {
            unsure: 12,
            unknown_api: 6,
            known_api: 2,
            custom_type: 5,
            each_yes: 2,
            social_login: 2,
        },
        /** Questions whose "yes" answer costs a point each (the prototype's scope-expanding answers). */
        yes_questions: ["seller", "team", "staff", "pay"] as const,
        /**
         * Finding (M9-T05): these deductions can remove at most 42 points (one of seller/team/staff at 12, pay 12,
         * login 12, unknown API 6), so the lowest reachable score is **58** and N-AI-01's "below 50 shows no
         * number" band never fires. The gate stays implemented because the rule is approved; whether the
         * deduction table should be stronger is N-EST-02.
         */
        lowest_reachable_score: 58,
    },
} as const;

/** The coefficient table with plain numbers, so a published rules version can supply its own values. */
export interface EstimateCoefficients {
    readonly overhead: number;
    readonly sigma_upper: number;
    readonly risk: {
        readonly base: number;
        readonly per_open_question: number;
        readonly unknown_api: number;
    };
    readonly roles: {
        readonly ux: number;
        readonly fe: number;
        readonly be: number;
        readonly qa_of_total: number;
        readonly pm_of_total: number;
    };
    readonly timeline: {
        readonly low_hours_per_week: number;
        readonly high_hours_per_week: number;
        readonly min_low_weeks: number;
        readonly min_gap_weeks: number;
    };
    readonly confidence: {
        readonly range_min: number;
        readonly analyst_min: number;
        readonly deductions: {
            readonly unsure: number;
            readonly unknown_api: number;
            readonly known_api: number;
            readonly custom_type: number;
            readonly each_yes: number;
            readonly social_login: number;
        };
        readonly yes_questions: readonly string[];
        readonly lowest_reachable_score: number;
    };
}

export const estimate_top_drivers = 3;

/**
 * How long a stored estimate stays current (M9-T11). The prototype rule is "estimates are indicative, valid 30
 * days" (plan §rules 2). This is **configuration, not policy**: one constant, stored on each snapshot as
 * `validityDays` so a later change never rewrites the window an older snapshot was issued under.
 */
export const estimate_validity_days = 30;
