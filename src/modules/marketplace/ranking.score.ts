import {
    fit_factor_labels,
    fit_factors,
    type FitFactor,
    type RankingConfig,
} from "@modules/marketplace/ranking.constants.js";

/**
 * The fit score (0 to 100) of one agency for one project. Pure: no database, no clock except the one passed in,
 * so every rule is a test. Sponsorship is deliberately not an input: paid placement never changes the score.
 *
 * Each factor yields a share from 0 to 1, or `null` when there is nothing to compare (the project did not say,
 * or the platform holds no data yet). A `null` factor is skipped and the remaining weights are renormalised, so
 * missing data never counts as a bad match. Timezone and language have no data source yet and are always skipped.
 */
export interface FitInput {
    readonly project: {
        readonly stack: readonly string[];
        readonly domains: readonly string[];
        readonly budgetMinor: number;
        readonly desiredWeeks: number | null;
    };
    /** `null` when the agency has no profile: nothing it offers can match. */
    readonly agency: {
        readonly stack: readonly string[];
        readonly domains: readonly string[];
        readonly minimumProjectMinor: number | null;
        readonly capacity: {
            readonly concurrentProjects: number;
            readonly availableFrom: Date | null;
        } | null;
        readonly activeProjects: number;
    } | null;
    readonly bid: { readonly amountMinor: number; readonly weeks: number } | null;
    readonly reviews: { readonly average: number | null; readonly count: number };
    readonly responseHours: number | null;
    readonly now: Date;
}

export interface FitFactorResult {
    readonly key: FitFactor;
    readonly label: string;
    readonly weight: number;
    /** 0 to 100, or null when the factor was skipped. */
    readonly score: number | null;
}

export interface FitResult {
    /** null when the project names no stack and no domain: there is nothing to match against. */
    readonly fit: number | null;
    readonly factors: readonly FitFactorResult[];
}

const clamp = (value: number): number => Math.min(1, Math.max(0, value));
const day_ms = 86_400_000;

const overlap = (wanted: readonly string[], offered: readonly string[]): number | null => {
    if (wanted.length === 0) return null;
    const have = new Set(offered);
    return wanted.filter((key) => have.has(key)).length / wanted.length;
};

const budgetShare = (input: FitInput): number | null => {
    const { project, agency, bid } = input;
    if (project.budgetMinor <= 0) return null;
    if (bid) {
        const away = Math.abs(bid.amountMinor - project.budgetMinor) / project.budgetMinor;
        // Within 10% of the budget is a full match; it falls to nothing at 60% away.
        return clamp(1 - Math.max(0, away - 0.1) / 0.5);
    }
    const minimum = agency?.minimumProjectMinor ?? null;
    if (minimum === null || minimum <= 0) return null;
    return clamp(project.budgetMinor / minimum);
};

const timelineShare = (input: FitInput): number | null => {
    const { project, agency, bid, now } = input;
    const parts: number[] = [];
    if (bid && project.desiredWeeks !== null) {
        parts.push(clamp(project.desiredWeeks / bid.weeks));
    }
    if (agency?.capacity) {
        const room = agency.activeProjects < agency.capacity.concurrentProjects ? 1 : 0.3;
        const from = agency.capacity.availableFrom;
        const wait = from ? Math.max(0, from.getTime() - now.getTime()) / day_ms : 0;
        const soon = wait <= 7 ? 1 : wait <= 30 ? 0.6 : 0.2;
        parts.push(room * soon);
    }
    return parts.length === 0 ? null : parts.reduce((a, b) => a + b, 0) / parts.length;
};

const reputationShare = (input: FitInput): number | null => {
    const parts: number[] = [];
    if (input.reviews.count > 0 && input.reviews.average !== null) {
        parts.push(clamp((input.reviews.average - 1) / 4));
    }
    if (input.responseHours !== null) {
        // Two hours or faster is full marks; two days or slower is none.
        parts.push(clamp(1 - (input.responseHours - 2) / 46));
    }
    return parts.length === 0 ? null : parts.reduce((a, b) => a + b, 0) / parts.length;
};

export const scoreFit = (input: FitInput, config: RankingConfig): FitResult => {
    const shares: Record<FitFactor, number | null> = {
        stack: overlap(input.project.stack, input.agency?.stack ?? []),
        domain: overlap(input.project.domains, input.agency?.domains ?? []),
        budget: budgetShare(input),
        timeline: timelineShare(input),
        locale: null,
        reputation: reputationShare(input),
    };
    const factors: FitFactorResult[] = fit_factors.map((key) => ({
        key,
        label: fit_factor_labels[key],
        weight: config.weights[key],
        score: shares[key] === null ? null : Math.round(shares[key] * 100),
    }));
    const hasRequirement = input.project.stack.length > 0 || input.project.domains.length > 0;
    let total = 0;
    let weight = 0;
    for (const key of fit_factors) {
        const share = shares[key];
        if (share === null) continue;
        total += config.weights[key] * share;
        weight += config.weights[key];
    }
    if (!hasRequirement || weight === 0) return { fit: null, factors };
    return { fit: Math.round((total / weight) * 100), factors };
};
