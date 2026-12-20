import { z } from "zod";
import {
    currencyDefinition,
    currencySchema,
    exponentOf,
    isSupportedCurrency,
    symbolOf,
    type SupportedCurrency,
} from "@shared/money/currency.js";

/**
 * Canonical money value (X-FIN-04, approved 2026-12-13).
 *
 * `amount_minor` is the amount in the currency's minor unit (BDT 125.50 →
 * 12550) and is always a safe integer. There is no float money type, no
 * Decimal128 and no rounding helper: fee, split and sign rules are deferred,
 * so this module exposes only exact integer operations.
 */
export interface Money {
    readonly amount_minor: number;
    readonly currency: SupportedCurrency;
}

/** Combining different currencies is a programming error, not a client error. */
export class CurrencyMismatchError extends Error {
    constructor(
        public readonly expected: SupportedCurrency,
        public readonly received: SupportedCurrency,
    ) {
        super(`Cannot combine ${received} with ${expected}`);
        this.name = "CurrencyMismatchError";
    }
}

const isSafeInteger = (value: number): boolean => Number.isSafeInteger(value);

/** An amount in minor units. Sign semantics are deferred, so negatives are not rejected here. */
export const amountMinorSchema = z.number().int().refine(isSafeInteger, {
    message: "amount_minor must be a safe integer",
});

export const moneySchema = z
    .strictObject({
        amount_minor: amountMinorSchema,
        currency: currencySchema,
    })
    .describe("Amount in the currency's minor unit, with its ISO-4217 code.");

const assertSafeAmount = (amount: number): number => {
    if (!isSafeInteger(amount)) throw new RangeError("Money amount exceeds the safe integer range");
    return amount;
};

const assertSameCurrency = (a: Money, b: Money): void => {
    if (a.currency !== b.currency) throw new CurrencyMismatchError(a.currency, b.currency);
};

const decimalPattern = /^-?\d+(?:\.(\d+))?$/;

/**
 * Parses a major-unit decimal string ("125.50") into exact minor units.
 *
 * String-based on purpose: no float arithmetic, and more decimals than the
 * currency allows are rejected instead of rounded (rounding is undecided).
 */
export const parseMoney = (input: string, currency: SupportedCurrency): Money => {
    const text = input.trim();
    if (!decimalPattern.test(text)) throw new RangeError(`"${input}" is not a decimal amount`);

    const exponent = exponentOf(currency);
    const [whole = "", fraction = ""] = text.split(".");
    if (fraction.length > exponent) {
        throw new RangeError(`${currency} amounts use at most ${exponent} decimal places`);
    }

    const negative = whole.startsWith("-");
    const digits = `${negative ? whole.slice(1) : whole}${fraction.padEnd(exponent, "0")}`;
    const amount = Number(digits) * (negative && Number(digits) !== 0 ? -1 : 1);

    return { amount_minor: assertSafeAmount(amount), currency };
};

/** Exact major-unit decimal string ("125.50"); never a float. */
export const toMajorString = (money: Money): string => {
    const exponent = exponentOf(money.currency);
    const negative = money.amount_minor < 0;
    const digits = String(Math.abs(money.amount_minor)).padStart(exponent + 1, "0");
    const whole = digits.slice(0, digits.length - exponent);
    const fraction = exponent === 0 ? "" : digits.slice(digits.length - exponent);
    return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
};

/** Display string such as "৳1,250.50". Grouping only, no rounding. */
export const formatMoney = (
    money: Money,
    options: { readonly locale?: string; readonly withSymbol?: boolean } = {},
): string => {
    const { locale = "en-US", withSymbol = true } = options;
    const text = toMajorString(money);
    const negative = text.startsWith("-");
    const [whole = "0", fraction] = (negative ? text.slice(1) : text).split(".");
    const grouped = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(
        Number(whole),
    );
    const body = fraction ? `${grouped}.${fraction}` : grouped;
    const prefix = withSymbol ? symbolOf(money.currency) : "";
    return `${negative ? "-" : ""}${prefix}${body}`;
};

/** Exact sum. Integer arithmetic only. */
export const addMoney = (a: Money, b: Money): Money => {
    assertSameCurrency(a, b);
    return {
        amount_minor: assertSafeAmount(a.amount_minor + b.amount_minor),
        currency: a.currency,
    };
};

export const subtractMoney = (a: Money, b: Money): Money => {
    assertSameCurrency(a, b);
    return {
        amount_minor: assertSafeAmount(a.amount_minor - b.amount_minor),
        currency: a.currency,
    };
};

export const sumMoney = (items: readonly Money[], currency: SupportedCurrency): Money => {
    let total = 0;
    for (const item of items) {
        if (item.currency !== currency) throw new CurrencyMismatchError(currency, item.currency);
        total = assertSafeAmount(total + item.amount_minor);
    }
    return { amount_minor: total, currency };
};

export const isZero = (money: Money): boolean => money.amount_minor === 0;

export const equalsMoney = (a: Money, b: Money): boolean =>
    a.currency === b.currency && a.amount_minor === b.amount_minor;

/** Zero in the given currency. */
export const zeroMoney = (currency: SupportedCurrency): Money => ({ amount_minor: 0, currency });

/** Currency metadata for API clients: code, exponent, name, symbol. */
export const currencyDescriptor = (currency: SupportedCurrency): CurrencyDefinitionView => {
    const { code, exponent, name, symbol } = currencyDefinition(currency);
    return { code, exponent, name, symbol };
};

export interface CurrencyDefinitionView {
    readonly code: string;
    readonly exponent: number;
    readonly name: string;
    readonly symbol: string;
}

export { isSupportedCurrency };
