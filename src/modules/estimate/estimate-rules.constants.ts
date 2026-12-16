import {
    estimate_coefficients,
    type EstimateCoefficients,
} from "@modules/estimate/estimate.constants.js";

/**
 * The ten estimation rules staff can change (N-EST-03, approved 2026-12-17).
 *
 * They are the admin screen's names for coefficients the engine already has. Version 1 is the built-in launch
 * values (N-EST-02), so nothing here is a new number: the defaults are read back from `estimate_coefficients`.
 */
export const estimate_rule_keys = [
    "unsure",
    "unknownApi",
    "knownApi",
    "custom",
    "addon",
    "social",
    "high",
    "med",
    "pctl",
    "contingency",
] as const;
export type EstimateRuleKey = (typeof estimate_rule_keys)[number];
export type EstimateRules = Readonly<Record<EstimateRuleKey, number>>;

/** Inclusive limits, whole numbers. A value outside them is refused, so a typo cannot publish a nonsense price. */
export const estimate_rule_limits: Readonly<Record<EstimateRuleKey, { min: number; max: number }>> =
    {
        unsure: { min: 0, max: 30 },
        unknownApi: { min: 0, max: 20 },
        knownApi: { min: 0, max: 10 },
        custom: { min: 0, max: 20 },
        addon: { min: 0, max: 10 },
        social: { min: 0, max: 10 },
        high: { min: 60, max: 95 },
        med: { min: 30, max: 70 },
        pctl: { min: 50, max: 99 },
        contingency: { min: 0, max: 50 },
    };

export const estimate_rule_labels: Readonly<Record<EstimateRuleKey, string>> = {
    unsure: "“Not sure” answer",
    unknownApi: "Integration with an unknown API",
    knownApi: "Integration with a known system",
    custom: "Custom feature",
    addon: "Each add-on answered “Yes”",
    social: "Social sign-in",
    high: "High confidence from",
    med: "Medium confidence from",
    pctl: "Upper range percentile",
    contingency: "Risk contingency",
};

/** Standard normal quantile (Acklam's approximation, error below 1.2e-9): the sigma multiple of a percentile. */
const normalQuantile = (p: number): number => {
    const a = [
        -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269,
        -30.66479806614716, 2.506628277459239,
    ];
    const b = [
        -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972,
        -13.28068155288572,
    ];
    const c = [
        -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734,
        4.374664141464968, 2.938163982698783,
    ];
    const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
    const low = 0.02425;
    if (p < low) {
        const q = Math.sqrt(-2 * Math.log(p));
        return (
            (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
            ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
        );
    }
    if (p > 1 - low) return -normalQuantile(1 - p);
    const q = p - 0.5;
    const r = q * q;
    return (
        ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
        (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
    );
};

/** The percentile the launch sigma multiple stands for (the prototype calls 1.04σ "85%"). */
const launch_percentile = 85;

/** The rules as the launch coefficients express them. */
export const default_estimate_rules: EstimateRules = {
    unsure: estimate_coefficients.confidence.deductions.unsure,
    unknownApi: estimate_coefficients.confidence.deductions.unknown_api,
    knownApi: estimate_coefficients.confidence.deductions.known_api,
    custom: estimate_coefficients.confidence.deductions.custom_type,
    addon: estimate_coefficients.confidence.deductions.each_yes,
    social: estimate_coefficients.confidence.deductions.social_login,
    high: estimate_coefficients.confidence.range_min,
    med: estimate_coefficients.confidence.analyst_min,
    pctl: launch_percentile,
    contingency: Math.round((estimate_coefficients.risk.base - 1) * 100),
};

/**
 * The engine coefficients a rules version produces. Everything the rules do not name (overhead, role shares,
 * timeline) stays as launched. A percentile equal to the launch one keeps the launch 1.04σ exactly, so version 1
 * reproduces the parity vectors; any other percentile uses the normal quantile.
 */
export const coefficientsFromRules = (rules: EstimateRules): EstimateCoefficients => ({
    ...estimate_coefficients,
    sigma_upper:
        rules.pctl === launch_percentile
            ? estimate_coefficients.sigma_upper
            : Math.round(normalQuantile(rules.pctl / 100) * 1000) / 1000,
    risk: { ...estimate_coefficients.risk, base: 1 + rules.contingency / 100 },
    confidence: {
        ...estimate_coefficients.confidence,
        range_min: rules.high,
        analyst_min: rules.med,
        deductions: {
            unsure: rules.unsure,
            unknown_api: rules.unknownApi,
            known_api: rules.knownApi,
            custom_type: rules.custom,
            each_yes: rules.addon,
            social_login: rules.social,
        },
    },
});

/** Problems with a full set of rules, as field messages. Empty means valid. */
export const ruleProblems = (rules: EstimateRules): { field: string; message: string }[] => {
    const problems: { field: string; message: string }[] = [];
    for (const key of estimate_rule_keys) {
        const { min, max } = estimate_rule_limits[key];
        const value = rules[key];
        if (!Number.isInteger(value) || value < min || value > max) {
            problems.push({
                field: key,
                message: `${estimate_rule_labels[key]} must be a whole number from ${min} to ${max}.`,
            });
        }
    }
    if (problems.length === 0 && rules.med >= rules.high) {
        problems.push({
            field: "med",
            message: "Medium confidence must start below the high confidence line.",
        });
    }
    return problems;
};
