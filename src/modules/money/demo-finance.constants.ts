import type { RevenueStream } from "@modules/money/money.constants.js";

/**
 * Canonical DEMO financial values for development and test fixtures (N-DEF-02, 2026-12-17 placeholders,
 * reconfirmed by the owner on 2026-12-19 as DEMO-only until the accountant supplies real values).
 *
 * These are NOT approved commercial terms. Every seed, legal DEMO page and UI placeholder that shows a
 * fee or invoice example must read these values so one surface never disagrees with another. The
 * accountant-approved real values replace the scheduled fee versions before production; this module is
 * not imported by production calculations (the live calculation reads `money_fee_versions`).
 */
export const demo_fee_versions: Readonly<
    Record<RevenueStream, { readonly kind: "percent" | "fixed"; readonly value: number }>
> = {
    /** Basis points: 500 = 5% of each released milestone. */
    transaction: { kind: "percent", value: 500 },
    /** BDT minor units: ৳1,000 per month. */
    subscription: { kind: "fixed", value: 100_000 },
    /** BDT minor units: ৳5,000 per campaign. */
    sponsorship: { kind: "fixed", value: 500_000 },
    /** BDT minor units: ৳2,000 per introduction. */
    introduction: { kind: "fixed", value: 200_000 },
};

/** DEMO invoice details (M14-T13): replace with the accountant's legal entity, BIN, VAT and retention. */
export const demo_invoice = {
    issuer: "ScopeWise (DEMO)",
    bin: "DEMO-BIN-0000000000",
    vatRateBps: 1500,
    vatLabel: "15% VAT (DEMO)",
    retentionYears: 6,
} as const;

/** Formats BDT minor units for DEMO copy and seeds without currency decimals. */
export const demo_bdt = (minor: number): string =>
    `৳${(minor / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

export const demo_fee_percent = (bps: number): string => `${bps / 100}%`;
