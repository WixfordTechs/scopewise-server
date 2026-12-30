# Money ledger — design review and invariants (R6-03, R6-13)

Date: 2026-12-19 · Repo: `scopewise-server`
Decisions behind this document: **X-FIN-04** (integer minor units, BDT at launch), **N-FIN-06 / P8 proposal
F-01…F-13** (money vocabulary, ledger, fees, reconciliation), **X-FIN-03** (review window/reminders),
**N-FIN-01/05** (withdrawals, invoices), **DS-11** (retention). **X-FIN-01 / R6-01** (payment provider) is
still pending; this review covers everything that does not depend on a provider.

## 1. Representation

- Amounts are `amount_minor`, a safe integer in the currency's minor unit (BDT exponent 2), always paired with
  the currency (`src/shared/money/`). No floats, no Decimal128.
- **Rounding** for the two ratios that exist today uses `roundHalfUp(numerator, denominator)` in
  `src/modules/money/services/ledger.service.ts`: non-negative safe integers only, positive denominator, and a
  remainder comparison (`remainder >= denominator - remainder`) so it cannot overflow the safe-integer range.
  It is used for a dispute split (`agencyPercent / 100`) and the transaction fee (`bps / 10_000`); no other
  percentage rounding exists in the money module. Invalid inputs throw `RangeError` rather than silently
  rounding.

## 2. Accounts and posting rules

`money_ledger_entries` (`src/modules/money/models/ledger-entry.model.ts`) is append-only. Accounts
(`src/modules/money/money.constants.ts`):

| Account                | Kind      | Normal balance | Party required |
| ---------------------- | --------- | -------------- | -------------- |
| `partner_cash`         | asset     | debit          | no             |
| `client_held`          | liability | credit         | yes            |
| `agency_owed`          | liability | credit         | yes            |
| `fees_unswept`         | liability | credit         | no             |
| `payout_in_transit`    | liability | credit         | yes            |
| `refund_in_transit`    | liability | credit         | yes            |
| `revenue_subscription` | revenue   | credit         | no             |
| `revenue_sponsorship`  | revenue   | credit         | no             |
| `revenue_introduction` | revenue   | credit         | no             |
| `revenue_transaction`  | revenue   | credit         | no             |

A posting (`LedgerService.post`) is accepted only when:

1. it has at least two lines, each line a positive safe integer `amountMinor`;
2. it has a non-empty `txKey` of at most 160 characters and a memo of at most 200 characters;
3. every line on a party account (`client_held`, `agency_owed`, `payout_in_transit`, `refund_in_transit`)
   names its `partyId`;
4. debits equal credits for that posting (and the sums stay safe integers);
5. its `txKey` has not been posted before — the unique `(txKey, line)` index and the replay check make a
   repeated command write nothing and return `false` (the caller may then read the existing state).

Because a replay is silently skipped rather than refused, the key must identify the **event**, not just the
record: a business record that can legitimately reach the same posting twice (a payout that failed and was
retried) carries its attempt round on the key (`payout:{id}:sent:1`), otherwise the second round posts nothing
while its state change still commits. `payout_ledger_key()` in `money.constants.ts` is the one place that rule is
implemented, and the notice/notification dedupe keys follow the same round numbering.

Append-only is enforced by the model, not convention: `updateOne`, `updateMany`, `findOneAndUpdate`,
`findOneAndReplace`, `replaceOne`, `deleteOne`, `deleteMany`, `findOneAndDelete`, `bulkWrite`, and `save()` on
an existing document all refuse before reaching MongoDB. A correction is a new posting with `reversal: true`
and reversed directions; the original lines stay.

## 3. Posting map (as built)

| Event                       | Debit                        | Credit                                                      | Tx key                     |
| --------------------------- | ---------------------------- | ----------------------------------------------------------- | -------------------------- |
| Milestone funded            | `partner_cash`               | `client_held` (client)                                      | `fund:{fundId}:in`         |
| Client/auto release (100 %) | `client_held` (client)       | `agency_owed` (agency), `fees_unswept` (fee)                | `fund:{fundId}:settle`     |
| Dispute split/refund        | `client_held` (client)       | `agency_owed`, `fees_unswept`, `refund_in_transit` (client) | `fund:{fundId}:settle`     |
| Fee sweep                   | `fees_unswept`               | `revenue_transaction`                                       | `sweep:{id}`               |
| Refund confirmed            | `refund_in_transit` (client) | `partner_cash`                                              | `refund:{refundId}:paid`   |
| Payout sent                 | `agency_owed` (agency)       | `payout_in_transit` (agency)                                | `payout:{payoutId}:sent`   |
| Payout paid                 | `payout_in_transit` (agency) | `partner_cash`                                              | `payout:{payoutId}:paid`   |
| Payout failed (reversal)    | `payout_in_transit` (agency) | `agency_owed` (agency)                                      | `payout:{payoutId}:failed` |

Every one of these is written in the **same transaction** as the fund/payout/refund/milestone state change, the
audit event and (where applicable) the outbox notice. A failure anywhere rolls all of it back.

## 4. Invariants

`LedgerService.integrity()` checks three things over the whole ledger:

1. **Global double entry:** total debits equal total credits.
2. **Per-posting double entry:** every `txKey` has net zero (debit − credit). Two opposite unbalanced postings
   cannot hide behind a balanced total.
3. **Cash identity:** `partner_cash = client_held + agency_owed + fees_unswept + payout_in_transit +
refund_in_transit + revenue_subscription + revenue_sponsorship + revenue_introduction +
revenue_transaction`. After a fee sweep the revenue stays in the partner account conceptually, as the
   comment in `ledger.service.ts` states.

Additional guarantees enforced by the commands (not asserted globally by `integrity`):

- a payout cannot exceed what the agency is owed (`sendPayout` re-checks `agency_owed` by party and takes the
  agency lock), and a withdrawal request is capped by owed minus requests still in review;
- a fund can settle only once (compare-and-set on `status: "held"`), and concurrent client release vs dispute
  settlement ends with one settlement posting;
- a payout can be sent, paid, or failed only from its expected status, so a retried `markPaid`/`failPayout`
  cannot move the ledger twice;
- fee sweeps and payout requests take a `money_locks` row so balance checks cannot race;
- fee versions are immutable and the version used is recorded on the settlement line (`feeVersion`).

## 5. Provider-independent tests (R6-13)

`tests/db/money.db.test.ts` (real replica set):

- posting validation, unique `txKey`, append-only guards and **every** mutation path incl. `bulkWrite`/`save`;
- reversal posting returns balances to the prior state and is flagged, never an edit;
- `integrity` catches a directly-inserted unbalanced posting even when global debits/credits and the cash
  identity still balance;
- rollback: a failing ledger write inside a settlement transaction leaves the fund held, the milestone
  submitted and no `money.fund_released` audit; the normal path can still settle afterwards;
- funding webhook replay (`recordFunding` same `partnerRef`) returns the same fund without a second posting,
  even after settlement; a second partner reference for the same milestone is refused (409);
- half-up split rounding with an indivisible amount (10,000,001 paisa split 50 % → agency 5,000,001, fee
  50,000, refund 5,000,000; debits = credits = 10,000,001);
- concurrent fee sweeps → one succeeds (409 for the other), `fees_unswept` returns to zero;
- concurrent `markPaid` on one payout → one 200 and one 409, exactly two `paid` ledger lines;
- concurrent client release vs dispute refund settles once; auto-release/reminders, refunds, payout checks,
  failed-payout reversal, revenue view and reconciliation are covered by the existing cases in the same file.

`tests/unit/ledger-rounding.test.ts` checks `roundHalfUp` against a BigInt reference across ordinary and
`Number.MAX_SAFE_INTEGER`-scale inputs and rejects invalid arguments.

## 6. Not covered yet (provider-gated, R6-04…R6-11)

Real payment-intent creation, provider webhook signature/replay/ordering (the `recordFunding` path is the
provider-independent half and is idempotent by `partnerRef`), actual partner payout settlement APIs,
provider-side reconciliation statements, and the admin/web "payment processing" screens stay blocked on
R6-01 (payment provider). Milestone invoices and credit notes are built (M14-T13): `INV-<project>-<n>` and
`CN-<project>-<n>` sequences are gap-free inside the ledger transaction, VAT-inclusive with the canonical
DEMO issuer/BIN/VAT snapshot until accountant values replace them; subscription/sponsorship/introduction
fee invoices reuse the service once M14-T11 billing exists.

**Sandbox testing note (2026-12-20):** the ShurjoPay sandbox adapter (`M14-T06` local testing only) records
its attempts in `money_payment_intents` and deliberately does **not** write to `money_funds`, the ledger,
invoices or milestone funding when a sandbox payment is verified (`realMoneyReceived: false`). Real
provider funding/payouts/reconciliation remain gated on the open X-FIN-01 / R6-01 decision.
