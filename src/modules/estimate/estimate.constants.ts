/**
 * Estimation engine coefficients (M9-T05).
 *
 * These are **parity values**: they are the constants the shipped web engine
 * (`scopewise-web/src/features/quick-estimate/lib/estimate-engine.ts`) has been using, ported so the server
 * computes the same hours for the same input. They are not new policy — the web file itself says they are
 * "illustrative product-design values, not approved commercial rules", so they are collected here (instead of
 * being scattered through the code) and recorded for owner confirmation as **N-EST-02**.
 *
 * Money is deliberately absent: the engine returns hours, roles, weeks and confidence. Turning hours into a
 * price needs a rounding rule (X-FIN-04 defers it; N-RATE-01), so `price` is `null` with the blocking row named.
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

export const estimate_top_drivers = 3;

/**
 * How long a stored estimate stays current (M9-T11). The prototype rule is "estimates are indicative, valid 30
 * days" (plan §rules 2). This is **configuration, not policy**: one constant, stored on each snapshot as
 * `validityDays` so a later change never rewrites the window an older snapshot was issued under.
 */
export const estimate_validity_days = 30;

/** Rows that block the money half of an estimate, named so the API can say why instead of guessing. */
export const estimate_money_blocker = {
    row: "N-RATE-01",
    reason: "Pricing needs a rounding rule for percentages and lines, which X-FIN-04 defers and the owner has not answered (N-RATE-01). The estimate returns hours, roles and weeks only.",
} as const;
