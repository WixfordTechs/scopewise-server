/**
 * Ranking vocabulary (X-MKT-01, approved 2026-12-14 as placeholders: weights 25/20/20/15/10/10, floor 60).
 * The numbers are defaults. They are read through the ranking config row, so the owner can change them without a
 * release. The public promise stays fixed in code: paid placement never changes the fit score.
 */
export const fit_factors = [
    "stack",
    "domain",
    "budget",
    "timeline",
    "locale",
    "reputation",
] as const;
export type FitFactor = (typeof fit_factors)[number];

export const fit_factor_labels: Readonly<Record<FitFactor, string>> = {
    stack: "Tech stack",
    domain: "Domain experience",
    budget: "Budget",
    timeline: "Timeline and capacity",
    locale: "Timezone and language",
    reputation: "Reviews and response",
};

export interface RankingConfig {
    /** 0 for the built-in defaults; the saved row's version otherwise. */
    readonly version: number;
    readonly weights: Readonly<Record<FitFactor, number>>;
    /** An agency below this fit for a project is not listed for it (needs a project with a stack or a domain). */
    readonly minimumFit: number;
    /** The top listed fit gets the BEST MATCH label only from this score up. */
    readonly bestMatchFrom: number;
}

export const default_ranking_config: RankingConfig = {
    version: 0,
    weights: { stack: 25, domain: 20, budget: 20, timeline: 15, locale: 10, reputation: 10 },
    minimumFit: 60,
    bestMatchFrom: 80,
};

export const bid_labels = ["BEST MATCH", "SPONSORED", "AFFILIATED"] as const;
export type BidLabel = (typeof bid_labels)[number];
