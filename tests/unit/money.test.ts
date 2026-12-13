import { describe, expect, it } from "vitest";
import {
    currency_registry,
    currencySchema,
    exponentOf,
    isSupportedCurrency,
    symbolOf,
    supported_currencies,
    type SupportedCurrency,
} from "@shared/money/currency.js";
import {
    CurrencyMismatchError,
    addMoney,
    amountMinorSchema,
    currencyDescriptor,
    equalsMoney,
    formatMoney,
    isZero,
    moneySchema,
    parseMoney,
    subtractMoney,
    sumMoney,
    toMajorString,
    zeroMoney,
    type Money,
} from "@shared/money/money.js";

const codes = Object.keys(currency_registry) as SupportedCurrency[];

describe("currency registry", () => {
    it("ships exactly the approved launch currency", () => {
        expect(codes).toEqual(["BDT"]);
        expect(supported_currencies).toEqual(["BDT"]);
    });

    it("defines the BDT minor unit as 2", () => {
        expect(exponentOf("BDT")).toBe(2);
        expect(currencyDescriptor("BDT")).toEqual({
            code: "BDT",
            exponent: 2,
            name: "Bangladeshi taka",
            symbol: symbolOf("BDT"),
        });
    });

    it("keeps every registry entry internally consistent", () => {
        for (const code of codes) {
            const entry = currency_registry[code];
            expect(entry.code).toBe(code);
            expect(entry.exponent).toBeGreaterThanOrEqual(0);
            expect(entry.exponent).toBeLessThanOrEqual(4);
            expect(entry.name.length).toBeGreaterThan(0);
            expect(currencySchema.safeParse(code).success).toBe(true);
        }
    });

    it("rejects unsupported currencies instead of defaulting", () => {
        for (const unsupported of ["USD", "EUR", "GBP", "JPY", "KWD", "bdt", "", "ANY"]) {
            expect(currencySchema.safeParse(unsupported).success, unsupported).toBe(false);
            expect(isSupportedCurrency(unsupported), unsupported).toBe(false);
        }
        expect(isSupportedCurrency("BDT")).toBe(true);
    });
});

describe("money schema", () => {
    it("accepts the canonical shape", () => {
        expect(moneySchema.parse({ amount_minor: 12_550, currency: "BDT" })).toEqual({
            amount_minor: 12_550,
            currency: "BDT",
        });
        expect(moneySchema.parse({ amount_minor: 0, currency: "BDT" })).toEqual({
            amount_minor: 0,
            currency: "BDT",
        });
    });

    it("rejects floats, unsafe integers, strings and unknown fields", () => {
        const invalid: unknown[] = [
            { amount_minor: 10.5, currency: "BDT" },
            { amount_minor: Number.MAX_SAFE_INTEGER + 2, currency: "BDT" },
            { amount_minor: Number.NaN, currency: "BDT" },
            { amount_minor: Number.POSITIVE_INFINITY, currency: "BDT" },
            { amount_minor: "12550", currency: "BDT" },
            { amount_minor: 12550, currency: "USD" },
            { amount_minor: 12550 },
            { currency: "BDT" },
            { amount_minor: 12550, currency: "BDT", extra: true },
        ];

        for (const value of invalid) {
            expect(moneySchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
        }
    });

    it("validates amount_minor on its own", () => {
        expect(amountMinorSchema.safeParse(1).success).toBe(true);
        expect(amountMinorSchema.safeParse(-1).success).toBe(true);
        expect(amountMinorSchema.safeParse(0.1).success).toBe(false);
    });
});

describe("major and minor units", () => {
    it("parses whole decimals exactly", () => {
        expect(parseMoney("10.00", "BDT").amount_minor).toBe(1_000);
        expect(parseMoney("125.50", "BDT").amount_minor).toBe(12_550);
        expect(parseMoney("1.00", "BDT").amount_minor).toBe(100);
        expect(parseMoney("1", "BDT").amount_minor).toBe(100);
        expect(parseMoney("0.01", "BDT").amount_minor).toBe(1);
        expect(parseMoney("0", "BDT").amount_minor).toBe(0);
        expect(parseMoney(" 42.5 ", "BDT").amount_minor).toBe(4_250);
        expect(parseMoney("1000000.99", "BDT").amount_minor).toBe(100_000_099);
    });

    it("keeps the sign without inventing a sign policy", () => {
        expect(parseMoney("-5.25", "BDT").amount_minor).toBe(-525);
        expect(parseMoney("-0.50", "BDT").amount_minor).toBe(-50);
    });

    it("rejects more decimals than the currency allows instead of rounding", () => {
        for (const bad of ["1.234", "0.001", "1.999"]) {
            expect(() => parseMoney(bad, "BDT"), bad).toThrow(/at most 2 decimal places/);
        }
    });

    it("rejects malformed input", () => {
        for (const bad of ["", " ", "abc", "1,000", ".50", "1.", "+5", "1e3", "--5", "5.5.5"]) {
            expect(() => parseMoney(bad, "BDT"), bad).toThrow(RangeError);
        }
    });

    it("renders exact major strings", () => {
        expect(toMajorString({ amount_minor: 1_000, currency: "BDT" })).toBe("10.00");
        expect(toMajorString({ amount_minor: 12_550, currency: "BDT" })).toBe("125.50");
        expect(toMajorString({ amount_minor: 1, currency: "BDT" })).toBe("0.01");
        expect(toMajorString({ amount_minor: 0, currency: "BDT" })).toBe("0.00");
        expect(toMajorString({ amount_minor: -525, currency: "BDT" })).toBe("-5.25");
        expect(toMajorString({ amount_minor: 100_000, currency: "BDT" })).toBe("1000.00");
    });

    it("round-trips parse → render for representative amounts", () => {
        for (const input of ["0.00", "0.01", "10.00", "125.50", "999999.99", "-5.25"]) {
            expect(toMajorString(parseMoney(input, "BDT"))).toBe(
                input.startsWith("-") ? `-${input.slice(1)}` : input,
            );
        }
    });

    it("formats for display without float arithmetic", () => {
        expect(formatMoney({ amount_minor: 12_550, currency: "BDT" })).toBe("৳125.50");
        expect(formatMoney({ amount_minor: 100_000, currency: "BDT" })).toBe("৳1,000.00");
        expect(formatMoney({ amount_minor: -525, currency: "BDT" })).toBe("-৳5.25");
        expect(formatMoney({ amount_minor: 1_000, currency: "BDT" }, { withSymbol: false })).toBe(
            "10.00",
        );
    });
});

describe("exact integer arithmetic", () => {
    const a: Money = { amount_minor: 1_000, currency: "BDT" };
    const b: Money = { amount_minor: 2_550, currency: "BDT" };

    it("adds and subtracts exactly", () => {
        expect(addMoney(a, b)).toEqual({ amount_minor: 3_550, currency: "BDT" });
        expect(subtractMoney(b, a)).toEqual({ amount_minor: 1_550, currency: "BDT" });
        // The classic float trap: 0.10 + 0.20 must be exactly 0.30.
        expect(addMoney(parseMoney("0.10", "BDT"), parseMoney("0.20", "BDT")).amount_minor).toBe(
            30,
        );
    });

    it("sums a list and returns zero for an empty one", () => {
        expect(sumMoney([a, b, a], "BDT")).toEqual({ amount_minor: 4_550, currency: "BDT" });
        expect(sumMoney([], "BDT")).toEqual({ amount_minor: 0, currency: "BDT" });
    });

    it("refuses to combine different currencies", () => {
        const foreign = { amount_minor: 1, currency: "USD" as unknown as SupportedCurrency };
        expect(() => addMoney(a, foreign)).toThrow(CurrencyMismatchError);
        expect(() => sumMoney([foreign], "BDT")).toThrow(CurrencyMismatchError);
    });

    it("refuses to overflow the safe integer range", () => {
        expect(() =>
            addMoney({ amount_minor: Number.MAX_SAFE_INTEGER, currency: "BDT" }, a),
        ).toThrow(RangeError);
    });

    it("compares and tests zero", () => {
        expect(equalsMoney(a, { amount_minor: 1_000, currency: "BDT" })).toBe(true);
        expect(equalsMoney(a, b)).toBe(false);
        expect(isZero(zeroMoney("BDT"))).toBe(true);
        expect(isZero(a)).toBe(false);
    });
});

describe("no rounding or fee helpers are exposed", () => {
    it("keeps percentage and fee arithmetic out of the money module", async () => {
        const module = await import("@shared/money/money.js");
        const exported = Object.keys(module);
        for (const forbidden of ["multiply", "percent", "fee", "commission", "split", "convert"]) {
            expect(exported.some((name) => name.toLowerCase().includes(forbidden))).toBe(false);
        }
    });
});
