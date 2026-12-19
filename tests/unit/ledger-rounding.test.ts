import { describe, expect, it } from "vitest";
import { roundHalfUp } from "@modules/money/services/ledger.service.js";

/** Exact BigInt half-up reference for non-negative inputs. */
const reference = (numerator: number, denominator: number): number =>
    Number((2n * BigInt(numerator) + BigInt(denominator)) / (2n * BigInt(denominator)));

describe("roundHalfUp (P8 F-02 / R6-13)", () => {
    it("matches exact integer half-up across ordinary and boundary values without overflow", () => {
        const cases: [number, number][] = [
            [0, 1],
            [0, 10_000],
            [1, 2],
            [3, 2],
            [150, 100],
            [149, 100],
            [250, 100],
            [1_000_050, 10_000],
            [1_000_150, 10_000],
            [9_999_999, 10_000],
            [Number.MAX_SAFE_INTEGER, 3],
            [Number.MAX_SAFE_INTEGER, 2],
            [Number.MAX_SAFE_INTEGER - 1, 10_000],
            [Number.MAX_SAFE_INTEGER, 1],
        ];
        for (const [numerator, denominator] of cases) {
            const got = roundHalfUp(numerator, denominator);
            expect(Number.isSafeInteger(got), `${numerator}/${denominator}`).toBe(true);
            expect(got, `${numerator}/${denominator}`).toBe(reference(numerator, denominator));
        }
    });

    it("refuses invalid inputs instead of silently rounding", () => {
        for (const [numerator, denominator] of [
            [-1, 100],
            [100, 0],
            [100, -1],
            [1.5, 100],
            [100, 2.5],
            [Number.NaN, 100],
            [100, Number.POSITIVE_INFINITY],
            [Number.MAX_SAFE_INTEGER + 1, 100],
        ] as const) {
            expect(() => roundHalfUp(numerator, denominator)).toThrow(RangeError);
        }
    });
});
