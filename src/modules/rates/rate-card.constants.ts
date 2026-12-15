import type { SupportedCurrency } from "@shared/money/currency.js";
import { supported_currencies } from "@shared/money/currency.js";

/**
 * Platform rate-card constants (M9-T04).
 *
 * Two things here are deliberately not policy:
 *
 * - **`rate_card_amount_max`** is a guard against a typo (BDT 100,000 an hour), not a price ceiling the business
 *   agreed to. It exists so an extra zero cannot become a published rate.
 * - **`rate_card_pm_share_max_bps`** bounds a share of build cost in basis points. X-FIN-04 explicitly defers
 *   *percentage calculation rounding*, so the share is **stored and never computed** until the owner answers
 *   N-RATE-01; storing it now is what makes that answer a one-line change later.
 */

export const rate_card_roles = ["ux", "fe", "be", "mob", "qa"] as const;
export type RateCardRole = (typeof rate_card_roles)[number];

export const rate_card_labels: Readonly<Record<RateCardRole, string>> = {
    ux: "UI / UX",
    fe: "Frontend",
    be: "Backend",
    mob: "Mobile",
    qa: "QA",
};

/** A single rate above BDT 100,000 an hour is a typo, not a decision. */
export const rate_card_amount_max = 10_000_000;

/** 10,000 basis points = 100%. */
export const rate_card_pm_share_max_bps = 10_000;

export const rate_card_note_length = { min: 0, max: 500 };
export const rate_card_versions_page_size = 20;
export const rate_card_versions_page_max = 100;

/**
 * X-FIN-04 fixes the launch currency at BDT and forbids the others. This constant exists so the module reads
 * the approved registry instead of hard-coding `"BDT"` in a service or a schema.
 */
export const rate_card_currency: SupportedCurrency = supported_currencies[0];
