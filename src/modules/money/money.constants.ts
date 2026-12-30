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

/** Subscription lifecycle (manual sandbox collection: the ShurjoPay Sandbox cannot charge on a schedule). */
export const subscription_statuses = [
    "pending_payment",
    "active",
    "past_due",
    "cancelled",
] as const;
export type SubscriptionStatus = (typeof subscription_statuses)[number];
export const subscription_plans = ["demo_monthly"] as const;
export type SubscriptionPlan = (typeof subscription_plans)[number];

/** Sponsorship payment state (sandbox collection only, never a recurring charge). */
export const sponsorship_payment_statuses = ["unpaid", "paid", "refunded"] as const;
export type SponsorshipPaymentStatus = (typeof sponsorship_payment_statuses)[number];

export const fund_statuses = ["held", "released", "refunded"] as const;
export type FundStatus = (typeof fund_statuses)[number];
export const release_hows = ["client", "auto", "dispute", "split", "refund"] as const;
export type ReleaseHow = (typeof release_hows)[number];
export const payout_statuses = ["review", "sent", "paid", "failed", "rejected"] as const;
export type PayoutStatus = (typeof payout_statuses)[number];

/**
 * The refund state machine. A dispute refund is created straight into `processing` (the money is already in
 * `refund_in_transit`); a customer request starts `requested` and must be approved by staff before any money
 * leaves. `done` and `failed` are terminal, and a failed refund returns the money to the client's held balance.
 */
export const refund_statuses = [
    "requested",
    "approved",
    "rejected",
    "processing",
    "done",
    "failed",
] as const;
export type RefundStatus = (typeof refund_statuses)[number];
export const refund_state_machine: Readonly<Record<RefundStatus, readonly RefundStatus[]>> = {
    requested: ["approved", "rejected"],
    approved: ["processing"],
    rejected: [],
    processing: ["done", "failed"],
    done: [],
    failed: [],
};
/** What created a refund: staff settling a dispute/split, or the client asking for one. */
export const refund_kinds = ["dispute", "customer_request"] as const;
export type RefundKind = (typeof refund_kinds)[number];

/**
 * The single label every simulated money operation carries. No sandbox provider can move real funds and the
 * ShurjoPay public Sandbox exposes no refund or payout operation, so the development workflow is simulated and
 * is always labelled this way. Nothing here may ever be presented as a real transfer.
 */
export const demo_simulated_label = "DEMO_SIMULATED" as const;

/**
 * Ledger key for a payout posting (F-07). The key is the idempotency guard, so a payout that failed and was
 * retried must not reuse the key of the round that was already posted: the first round keeps the plain key and
 * every later round carries its round number. Without the round, the re-send after a retry would collide with
 * the first `sent` posting, the ledger would skip it, and the agency's balance would be withdrawable twice.
 */
export const payout_ledger_key = (
    payoutId: string,
    phase: "sent" | "paid" | "failed",
    attemptRound: number,
): string =>
    attemptRound > 0
        ? `payout:${payoutId}:${phase}:${attemptRound}`
        : `payout:${payoutId}:${phase}`;

/** Settlement records: what an agency is owed for a period, before and after payouts. */
export const settlement_statuses = ["draft", "confirmed", "void"] as const;
export type SettlementStatus = (typeof settlement_statuses)[number];

/** Provider statement import row states. */
export const statement_row_states = [
    "matched",
    "unmatched",
    "mismatch",
    "duplicate",
    "invalid",
] as const;
export type StatementRowState = (typeof statement_row_states)[number];
export const fee_taxes = ["Exclusive · VAT where required", "Inclusive of VAT", "No tax"] as const;
export const fee_regions = ["All countries", "Bangladesh only", "Outside Bangladesh"] as const;

/** Fixed display labels for each fee version; the sponsorship campaign label follows N-DEF-02. */
export const fee_units: Readonly<Record<RevenueStream, string>> = {
    subscription: "per month",
    sponsorship: "per campaign",
    introduction: "per introduction",
    transaction: "of each released milestone",
};
