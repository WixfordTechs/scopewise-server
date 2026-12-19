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

/**
 * N-FIN-01: the minimum withdrawal is admin-editable (Settings). This is the launch default, ৳1,000, used until an
 * admin saves a value; it is a recommendation, not an owner-approved figure. The limits only guard against a typo.
 */
export const minimum_payout_default_minor = 100_000;
export const minimum_payout_limits_minor = { min: 10_000, max: 100_000_000 } as const;

/** How an agency can be paid out. Account names are checked against the agency's business name by staff. */
export const payout_methods = ["bKash", "Nagad", "Rocket", "Bank transfer"] as const;
export type PayoutMethod = (typeof payout_methods)[number];

export const fund_statuses = ["held", "released", "refunded"] as const;
export type FundStatus = (typeof fund_statuses)[number];
export const release_hows = ["client", "auto", "dispute", "split"] as const;
export type ReleaseHow = (typeof release_hows)[number];
export const payout_statuses = ["review", "sent", "paid", "failed", "rejected"] as const;
export type PayoutStatus = (typeof payout_statuses)[number];
export const refund_statuses = ["processing", "done"] as const;
export const fee_taxes = ["Exclusive · VAT where required", "Inclusive of VAT", "No tax"] as const;
export const fee_regions = ["All countries", "Bangladesh only", "Outside Bangladesh"] as const;

/** Fixed display labels for each fee version; the sponsorship campaign label follows N-DEF-02. */
export const fee_units: Readonly<Record<RevenueStream, string>> = {
    subscription: "per month",
    sponsorship: "per campaign",
    introduction: "per introduction",
    transaction: "of each released milestone",
};
