/**
 * Money vocabulary (P8, proposal F-01…F-13, approved 2026-12-16 as N-FIN-06). BDT only, integer minor units
 * (X-FIN-04). No provider is chosen (X-FIN-01), so nothing here talks to a payment partner.
 */
export const ledger_accounts = [
    "partner_cash",
    "client_held",
    "agency_owed",
    "fees_unswept",
    "payout_in_transit",
    "refund_in_transit",
    "revenue_subscription",
    "revenue_sponsorship",
    "revenue_introduction",
    "revenue_transaction",
] as const;
export type LedgerAccount = (typeof ledger_accounts)[number];

/** Assets grow on a debit; liabilities and revenue grow on a credit. */
export const account_kind: Readonly<Record<LedgerAccount, "asset" | "liability" | "revenue">> = {
    partner_cash: "asset",
    client_held: "liability",
    agency_owed: "liability",
    fees_unswept: "liability",
    payout_in_transit: "liability",
    refund_in_transit: "liability",
    revenue_subscription: "revenue",
    revenue_sponsorship: "revenue",
    revenue_introduction: "revenue",
    revenue_transaction: "revenue",
};

export const revenue_streams = [
    "subscription",
    "sponsorship",
    "introduction",
    "transaction",
] as const;
export type RevenueStream = (typeof revenue_streams)[number];

/** X-FIN-03: the client's review window and the reminder days. */
export const auto_release_days = 14;
export const reminder_days = [7, 13] as const;
/** The daily job runs once after 06:00 in Dhaka (X-FIN-03). */
export const job_hour_dhaka = 6;

/** N-FIN-01: minimum withdrawal is config. Placeholder ৳2,000 until the owner sets it. */
export const minimum_payout_minor = 200_000;

export const fund_statuses = ["held", "released", "refunded"] as const;
export type FundStatus = (typeof fund_statuses)[number];
export const release_hows = ["client", "auto", "dispute", "split"] as const;
export type ReleaseHow = (typeof release_hows)[number];
export const payout_statuses = ["review", "sent", "paid", "failed", "rejected"] as const;
export type PayoutStatus = (typeof payout_statuses)[number];
export const refund_statuses = ["processing", "done"] as const;
export const fee_taxes = ["Exclusive · VAT where required", "Inclusive of VAT", "No tax"] as const;
export const fee_regions = ["All countries", "Bangladesh only", "Outside Bangladesh"] as const;
