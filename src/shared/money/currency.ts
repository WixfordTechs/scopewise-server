import { z } from "zod";

/** One currency the platform can store; `exponent` is its ISO-4217 minor unit. */
export interface CurrencyDefinition {
    readonly code: string;
    /** Minor-unit exponent: 2 for BDT, 0 for JPY, 3 for KWD. Never assume 2 outside this table. */
    readonly exponent: number;
    readonly name: string;
    readonly symbol: string;
}

/**
 * Every supported currency, keyed by ISO-4217 code (X-FIN-04, approved 2026-12-13).
 *
 * Launch scope is BDT only. Adding a currency later is one entry here; no other
 * module may hard-code a code, a symbol or a two-decimal assumption.
 */
export const currency_registry = {
    BDT: { code: "BDT", exponent: 2, name: "Bangladeshi taka", symbol: "৳" },
} as const satisfies Record<string, CurrencyDefinition>;

export type SupportedCurrency = keyof typeof currency_registry;

export const supported_currencies = Object.keys(currency_registry) as [
    SupportedCurrency,
    ...SupportedCurrency[],
];

export const currencySchema = z.enum(supported_currencies);

export const isSupportedCurrency = (value: string): value is SupportedCurrency =>
    Object.hasOwn(currency_registry, value);

/** Minor-unit exponent of a supported currency. */
export const exponentOf = (currency: SupportedCurrency): number =>
    currency_registry[currency].exponent;

export const currencyDefinition = (currency: SupportedCurrency): CurrencyDefinition =>
    currency_registry[currency];

/** Symbol for display; empty when a currency has no shipped symbol yet. */
export const symbolOf = (currency: SupportedCurrency): string => currency_registry[currency].symbol;
