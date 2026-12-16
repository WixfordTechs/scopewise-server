import { describe, expect, it } from "vitest";
import {
    priceEstimate,
    roundHalfUp,
    shareHalfUp,
    type PricingCard,
} from "@modules/estimate/estimate.pricing.js";

/**
 * N-RATE-01 (owner, 2026-12-16): round half up once per line, PM share of the rounded build lines, total from
 * the rounded lines. The numbers below are worked by hand so the rule, not the implementation, is the oracle.
 */

const card = (overrides: Partial<PricingCard> = {}): PricingCard => ({
    version: 3,
    currency: "BDT",
    exponent: 2,
    pmShareBps: 1_000, // 10 %
    rates: { ux: 250_000, fe: 300_000, be: 320_000, mob: 340_000, qa: 180_000 },
    ...overrides,
});

const result = (hours: { ux: number; fe: number; be: number; qa: number; pm?: number }) => ({
    risk: 1.15,
    full: { expectedHours: 100, lowHours: 130, highHours: 150 },
    roles: [
        { name: "UI / UX", hours: hours.ux },
        { name: "Frontend", hours: hours.fe },
        { name: "Backend", hours: hours.be },
        { name: "QA", hours: hours.qa },
        { name: "PM / BA", hours: hours.pm ?? 12 },
    ],
});

describe("rounding", () => {
    it("rounds half up and never to even", () => {
        expect(roundHalfUp(0.5)).toBe(1);
        expect(roundHalfUp(1.5)).toBe(2);
        expect(roundHalfUp(2.5)).toBe(3);
        expect(roundHalfUp(2.49)).toBe(2);
        expect(shareHalfUp(5, 1_000)).toBe(1); // 0.5 → 1
        expect(shareHalfUp(4, 1_000)).toBe(0); // 0.4 → 0
        expect(shareHalfUp(15, 1_000)).toBe(2); // 1.5 → 2
        expect(shareHalfUp(25, 1_000)).toBe(3); // 2.5 → 3 (banker's would say 2)
    });
});

describe("priceEstimate", () => {
    it("prices each role line, adds the PM share of the rounded build, and sums the rounded lines", () => {
        // factor low = 130/100 = 1.3 ; high = 150*1.15/100 = 1.725
        const outcome = priceEstimate(result({ ux: 12, fe: 36, be: 52, qa: 18 }), card());
        expect(outcome.blocked).toBeNull();
        const price = outcome.price!;

        // ux 12×1.3×250000 = 3 900 000 ; fe 36×1.3×300000 = 14 040 000 ; be 52×1.3×320000 = 21 632 000 ;
        // qa 18×1.3×180000 = 4 212 000  → build 43 784 000, PM 10 % = 4 378 400
        expect(price.low.lines).toEqual([
            { role: "ux", minor: 3_900_000 },
            { role: "fe", minor: 14_040_000 },
            { role: "be", minor: 21_632_000 },
            { role: "qa", minor: 4_212_000 },
        ]);
        expect(price.low.pmMinor).toBe(4_378_400);
        expect(price.low.totalMinor).toBe(48_162_400);
        expect(price.high.totalMinor).toBeGreaterThan(price.low.totalMinor);
        expect(price.rounding).toBe("half_up");
        expect(price.rateCardVersion).toBe(3);
    });

    it("does not price the engine's PM hours: the PM line is a share, never hours × rate", () => {
        const a = priceEstimate(result({ ux: 12, fe: 36, be: 52, qa: 18, pm: 12 }), card());
        const b = priceEstimate(result({ ux: 12, fe: 36, be: 52, qa: 18, pm: 999 }), card());
        expect(a.price?.low.totalMinor).toBe(b.price?.low.totalMinor);
    });

    it("rounds each line before summing, so the total can differ from the unrounded sum by a unit", () => {
        // 0.3333 h × 1.3 × 300 000 = 129 987 exactly-ish; use values that land on .5 after scaling.
        const odd = priceEstimate(
            {
                ...result({ ux: 0, fe: 0.5 / 1.3 / 1, be: 0, qa: 0 }),
                full: { expectedHours: 1, lowHours: 1.3, highHours: 1.3 },
            },
            card({ rates: { ux: 1, fe: 1, be: 1, mob: 1, qa: 1 }, pmShareBps: 0 }),
        );
        // 0.5 minor units, half up → 1.
        expect(odd.price?.low.lines[0]?.minor).toBe(1);
        expect(odd.price?.low.totalMinor).toBe(1);
    });

    it("charges no PM line when the share is zero", () => {
        const outcome = priceEstimate(
            result({ ux: 12, fe: 36, be: 52, qa: 18 }),
            card({ pmShareBps: 0 }),
        );
        expect(outcome.price?.low.pmMinor).toBe(0);
    });

    it("refuses to price with no published card", () => {
        const outcome = priceEstimate(result({ ux: 12, fe: 36, be: 52, qa: 18 }), null);
        expect(outcome.price).toBeNull();
        expect(outcome.blocked?.row).toBe("rate-card");
    });

    it("refuses a card that leaves needed work free, naming the role", () => {
        const outcome = priceEstimate(
            result({ ux: 12, fe: 36, be: 52, qa: 18 }),
            card({ rates: { ux: 250_000, fe: 300_000, be: 0, mob: 0, qa: 180_000 } }),
        );
        expect(outcome.price).toBeNull();
        expect(outcome.blocked?.row).toBe("rate-card-incomplete");
        expect(outcome.blocked?.reason).toMatch(/Backend/);
    });

    it("ignores an unused role with no rate (no mobile hours, no mobile rate needed)", () => {
        const outcome = priceEstimate(
            result({ ux: 12, fe: 36, be: 52, qa: 18 }),
            card({ rates: { ux: 250_000, fe: 300_000, be: 320_000, mob: 0, qa: 180_000 } }),
        );
        expect(outcome.price).not.toBeNull();
    });
});
