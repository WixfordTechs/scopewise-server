import type { EstimateResult } from "@modules/estimate/estimate.engine.js";
import { rate_card_roles, type RateCardRole } from "@modules/rates/rate-card.constants.js";

/**
 * Turning hours into money (N-RATE-01, approved 2026-12-16, option A).
 *
 * Pure, like the engine: it takes the engine's result and one **published** rate card and returns integer minor
 * units. The rules, each of which is the owner's answer or a direct consequence of it:
 *
 * - every priced role line is `hours × factor × hourly rate`, rounded **half up** to a whole minor unit;
 * - the PM line is `pmShareBps` of the **rounded** build lines, rounded half up;
 * - the total is the sum of the **rounded** lines, so it can differ from an unrounded sum by ±1 minor unit;
 * - the low and high sides scale the expected hours by the range factors the engine already uses for hours
 *   (`lowHours / expectedHours`, and `highHours × risk / expectedHours`, the prototype's price rule).
 *
 * The engine's "PM / BA" hours stay informational: the PM line is priced by share, never by an hourly rate, so
 * nothing is charged twice.
 */

export const pricing_rounding = "half_up" as const;

const role_of: Readonly<Record<string, RateCardRole>> = {
    "UI / UX": "ux",
    Frontend: "fe",
    Backend: "be",
    Mobile: "mob",
    QA: "qa",
};

export interface PricingCard {
    readonly version: number;
    readonly currency: string;
    readonly exponent: number;
    readonly pmShareBps: number;
    readonly rates: Readonly<Record<RateCardRole, number>>;
}

export interface PricedLine {
    readonly role: RateCardRole;
    readonly minor: number;
}

export interface PriceSide {
    readonly lines: readonly PricedLine[];
    readonly pmMinor: number;
    readonly totalMinor: number;
}

export interface EstimatePrice {
    readonly currency: string;
    readonly exponent: number;
    readonly rateCardVersion: number;
    readonly rounding: typeof pricing_rounding;
    readonly pmShareBps: number;
    readonly low: PriceSide;
    readonly high: PriceSide;
}

export type PriceOutcome =
    | { readonly price: EstimatePrice; readonly blocked: null }
    | { readonly price: null; readonly blocked: { readonly row: string; readonly reason: string } };

/** Round half up for a non-negative number. */
export const roundHalfUp = (value: number): number => Math.floor(value + 0.5);

/** Share of a whole-number amount in basis points, exact in integers, rounded half up. */
export const shareHalfUp = (amountMinor: number, bps: number): number =>
    Math.floor((amountMinor * bps + 5_000) / 10_000);

const blocked = (row: string, reason: string): PriceOutcome => ({
    price: null,
    blocked: { row, reason },
});

export const priceEstimate = (
    result: Pick<EstimateResult, "roles" | "full" | "risk">,
    card: PricingCard | null,
): PriceOutcome => {
    if (card === null) {
        return blocked(
            "rate-card",
            "No rate card is published yet, so the estimate returns hours, roles and weeks only.",
        );
    }
    if (result.full.expectedHours <= 0) {
        return blocked("hours", "There are no hours to price.");
    }

    const priced = result.roles.filter((role) => role.name in role_of && role.hours > 0);
    const unpriced = priced.filter((role) => (card.rates[role_of[role.name]!] ?? 0) <= 0);
    if (unpriced.length > 0) {
        return blocked(
            "rate-card-incomplete",
            `The published rate card has no rate for ${unpriced.map((role) => role.name).join(", ")}, so a price would leave that work free.`,
        );
    }

    const side = (factor: number): PriceSide => {
        const lines = rate_card_roles.flatMap((key) => {
            const role = priced.find((entry) => role_of[entry.name] === key);
            if (!role) return [];
            return [{ role: key, minor: roundHalfUp(role.hours * factor * card.rates[key]) }];
        });
        const build = lines.reduce((sum, line) => sum + line.minor, 0);
        const pmMinor = shareHalfUp(build, card.pmShareBps);
        return { lines, pmMinor, totalMinor: build + pmMinor };
    };

    const expected = result.full.expectedHours;
    return {
        blocked: null,
        price: {
            currency: card.currency,
            exponent: card.exponent,
            rateCardVersion: card.version,
            rounding: pricing_rounding,
            pmShareBps: card.pmShareBps,
            low: side(result.full.lowHours / expected),
            high: side((result.full.highHours * result.risk) / expected),
        },
    };
};
