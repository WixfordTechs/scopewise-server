import {
    estimate_coefficients,
    estimate_top_drivers,
    type EstimateCoefficients,
} from "@modules/estimate/estimate.constants.js";

/**
 * The estimation engine (M9-T05), ported from the web engine for parity.
 *
 * Pure on purpose: it takes a **feature catalog** (hours per feature, which is what a published library version
 * carries) and a small set of inputs, and returns numbers. It does not read the database, the clock or the
 * request, so the same function that answers an API call is the one the parity vectors test.
 *
 * Hours are floats, exactly as the prototype computes them: rounding them would change parity and would also be
 * a policy decision about how hours are quoted.
 */

export interface EstimateFeatureHours {
    readonly key: string;
    readonly name: string;
    readonly optimistic: number;
    readonly likely: number;
    readonly pessimistic: number;
}

export type EstimateCatalog = Readonly<Record<string, EstimateFeatureHours>>;

export interface EstimateInput {
    readonly catalog: EstimateCatalog;
    /** Every feature in scope (full build). */
    readonly featureKeys: readonly string[];
    /** The subset that belongs to the MVP. */
    readonly mvpKeys: readonly string[];
    /** Optional: how many questions the answers left open. Defaults to 0. */
    readonly openQuestions?: number;
    /** `"unknown"` adds the integration risk; anything else adds none, as in the web engine. */
    readonly integ?: string;
    /** Raw answers, used only for the confidence score. */
    readonly answers?: Readonly<Record<string, string>>;
}

export interface EstimateRangeHours {
    readonly expectedHours: number;
    readonly lowHours: number;
    readonly highHours: number;
}

export interface EstimateRoleHours {
    readonly name: string;
    readonly hours: number;
}

export interface EstimateDriverHours {
    readonly key: string;
    readonly name: string;
    readonly hours: number;
}

export const confidenceLevels = ["high", "med", "low"] as const;
export type ConfidenceLevel = (typeof confidenceLevels)[number];

/**
 * What the caller may show (N-AI-01, approved 2026-12-14):
 * - `range`: 75+ and not a custom project — show the hour range;
 * - `analyst`: 50–74, or any custom project — an analyst reviews before a number is shown;
 * - `no_number`: below 50 — no number is shown at all.
 */
export const estimateGates = ["range", "analyst", "no_number"] as const;
export type EstimateGate = (typeof estimateGates)[number];

export interface EstimateConfidence {
    readonly score: number;
    readonly level: ConfidenceLevel;
    readonly gate: EstimateGate;
    /** Why that gate was chosen, in words a screen can print. */
    readonly reason: string;
}

export interface EstimateResult {
    readonly libraryFeatures: number;
    readonly risk: number;
    readonly full: EstimateRangeHours;
    readonly mvp: EstimateRangeHours;
    readonly roles: readonly EstimateRoleHours[];
    readonly drivers: readonly EstimateDriverHours[];
    readonly timelineWeeks: readonly [number, number];
    readonly confidence: EstimateConfidence;
}

const expectedOf = (feature: EstimateFeatureHours): number =>
    (feature.optimistic + 4 * feature.likely + feature.pessimistic) / 6;

const pert = (
    catalog: EstimateCatalog,
    keys: readonly string[],
): { expected: number; standardDeviation: number } => {
    let expected = 0;
    let variance = 0;
    for (const key of keys) {
        const feature = catalog[key];
        if (!feature) throw new Error(`Feature "${key}" is not in the published library.`);
        expected += expectedOf(feature);
        const standardDeviation = (feature.pessimistic - feature.optimistic) / 6;
        variance += standardDeviation * standardDeviation;
    }
    return { expected, standardDeviation: Math.sqrt(variance) };
};

const rangeOf = (
    catalog: EstimateCatalog,
    keys: readonly string[],
    coefficients: EstimateCoefficients,
): EstimateRangeHours => {
    const { expected, standardDeviation } = pert(catalog, keys);
    const { overhead, sigma_upper } = coefficients;
    return {
        expectedHours: expected,
        lowHours: expected * overhead,
        highHours: (expected + sigma_upper * standardDeviation) * overhead,
    };
};

/**
 * The prototype's deductions, ported as-is.
 *
 * The web engine scores only the questions it considers *visible* for the given answers, and three questions are
 * gated by the project type (the question graph itself arrives with M9-T09). Scoring a question the client was
 * never asked would quietly cost a point per stray answer, which is exactly how the first parity run failed —
 * so the same three visibility rules live here rather than being assumed away.
 */
const question_visibility: Readonly<Record<string, string>> = {
    seller: "market",
    team: "saas",
    staff: "booking",
};

const isVisible = (id: string, answers: Readonly<Record<string, string>>): boolean => {
    const required = question_visibility[id];
    return required === undefined || answers.type === required;
};

/**
 * Only these questions offer a “not sure” option, so only these can cost the unsure deduction. `integ: "ns"` is
 * a real answer in the prototype's scope logic (it becomes an open question), but the integration question has no
 * such option — the first parity run caught exactly that and was 12 points off.
 */
const unsure_questions = new Set(["seller", "team", "staff", "pay", "login"]);

const scoreOf = (
    answers: Readonly<Record<string, string>>,
    coefficients: EstimateCoefficients,
): number => {
    const { deductions, yes_questions } = coefficients.confidence;
    let score = 100;

    for (const [id, value] of Object.entries(answers)) {
        if (!value) continue;
        if (!isVisible(id, answers)) continue;
        // The prototype's deduction table, keyed by the answer that caused it. `ns` is the "not sure" option.
        if (value === "ns" && unsure_questions.has(id)) score -= deductions.unsure;
        if (id === "integ" && value === "unknown") score -= deductions.unknown_api;
        if (id === "integ" && value === "known") score -= deductions.known_api;
        if (id === "type" && value === "custom") score -= deductions.custom_type;
        if (yes_questions.includes(id) && value === "yes") {
            score -= deductions.each_yes;
        }
        if (id === "login" && value === "social") score -= deductions.social_login;
    }

    return Math.max(0, Math.min(100, score));
};

export const confidenceOf = (
    answers: Readonly<Record<string, string>>,
    coefficients: EstimateCoefficients = estimate_coefficients,
): EstimateConfidence => {
    const { range_min, analyst_min } = coefficients.confidence;
    const score = scoreOf(answers, coefficients);
    let level: ConfidenceLevel = score >= range_min ? "high" : score >= analyst_min ? "med" : "low";
    // N-AI-01: a custom project always goes to an analyst, whatever the answers scored.
    const isCustom = answers.type === "custom";
    if (isCustom && level === "high") level = "med";

    const gate: EstimateGate =
        level === "high" ? "range" : level === "med" ? "analyst" : "no_number";
    const reason =
        level === "low"
            ? "The answers left too much open to show a number. An analyst can help."
            : isCustom
              ? "A custom project is always reviewed by an analyst before a range is shown."
              : level === "high"
                ? "Enough answers to show a range."
                : "An analyst reviews this before a range is shown.";

    return { score, level, gate, reason };
};

export const computeEstimate = (
    input: EstimateInput,
    coefficients: EstimateCoefficients = estimate_coefficients,
): EstimateResult => {
    const { catalog, featureKeys, mvpKeys } = input;
    const answers = input.answers ?? {};
    const openQuestions = input.openQuestions ?? 0;
    const { risk: riskCoefficients, roles: roleShares, timeline } = coefficients;

    const risk =
        riskCoefficients.base +
        riskCoefficients.per_open_question * openQuestions +
        (input.integ === "unknown" ? riskCoefficients.unknown_api : 0);

    const full = rangeOf(catalog, featureKeys, coefficients);
    const mvp = rangeOf(catalog, mvpKeys, coefficients);

    const mobile = featureKeys.includes("mobile") ? pert(catalog, ["mobile"]).expected : 0;
    const rest = full.expectedHours - mobile;

    const roles: EstimateRoleHours[] = [
        { name: "UI / UX", hours: rest * roleShares.ux },
        { name: "Frontend", hours: rest * roleShares.fe },
        { name: "Backend", hours: rest * roleShares.be },
    ];
    if (mobile) roles.push({ name: "Mobile", hours: mobile });
    roles.push({ name: "QA", hours: full.expectedHours * roleShares.qa_of_total });
    roles.push({ name: "PM / BA", hours: full.expectedHours * roleShares.pm_of_total });

    const drivers: EstimateDriverHours[] = featureKeys
        .map((key) => {
            const feature = catalog[key];
            if (!feature) throw new Error(`Feature "${key}" is not in the published library.`);
            return { key, name: feature.name, hours: expectedOf(feature) };
        })
        .sort((left, right) => right.hours - left.hours)
        .slice(0, estimate_top_drivers);

    const lowWeeks = Math.max(
        timeline.min_low_weeks,
        Math.ceil(full.lowHours / timeline.low_hours_per_week),
    );
    const highWeeks = Math.max(
        lowWeeks + timeline.min_gap_weeks,
        Math.ceil((full.highHours * risk) / timeline.high_hours_per_week),
    );

    return {
        libraryFeatures: Object.keys(catalog).length,
        risk,
        full,
        mvp,
        roles,
        drivers,
        timelineWeeks: [lowWeeks, highWeeks],
        confidence: confidenceOf(answers, coefficients),
    };
};
