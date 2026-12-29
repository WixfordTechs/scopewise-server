# DEMO payment materials — development fixtures only

> **DEMO / NOT LEGALLY VALID.** Nothing in this file is legal advice, a contract, a licence, a registration or
> an approval. Every value is a placeholder for development workflows. No lawyer, accountant or partner has
> reviewed any of it, and none of it satisfies the D-M14-01 live gate
> (`docs/payment-live-activation.md`).

This file lists the **development fixtures** that let payment workflows run before the real documents exist.
Each row names the real production value that must replace it and who owns it. The live gate checks
_attestation references in configuration_, never these fixtures, so a demo value cannot accidentally unlock
live money.

| Demo material                                                          | Where it lives now                                                              | Placeholder values                                                                           | Real value that must replace it                                                     | Owner                                           |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------- |
| Marketplace partner agreement                                          | this file (template below)                                                      | `DEMO_PARTNER`, `TBD_LEGAL_REVIEW`                                                           | Signed partner contract (reference recorded in `PAYMENT_LIVE_PARTNER_CONTRACT_REF`) | owner + lawyer                                  |
| Payment processing terms                                               | this file                                                                       | `DEMO_ONLY`, `TBD_LEGAL_REVIEW`                                                              | Terms approved by the partner and the lawyer                                        | lawyer                                          |
| Settlement & payout terms                                              | this file                                                                       | `DEMO_ONLY`, `TBD_OWNER_APPROVAL`                                                            | Partner contract settlement schedule, payout cut-off and fees                       | owner + partner                                 |
| Refund policy                                                          | published DEMO legal page (admin legal editor)                                  | AI-generated DEMO text                                                                       | Lawyer-approved refund policy text                                                  | lawyer                                          |
| Chargeback / dispute handling policy                                   | this file                                                                       | `TBD_OWNER_APPROVAL`                                                                         | Partner contract chargeback liability and fee terms                                 | owner + partner                                 |
| KYC/AML responsibility matrix                                          | this file                                                                       | `TBD_LEGAL_REVIEW`                                                                           | Confirmed delegation recorded as `PAYMENT_LIVE_KYC_DELEGATION=confirmed`            | lawyer + partner                                |
| Partner operational information (contact, escalation, settlement days) | this file                                                                       | `DEMO_PARTNER`, `TBD_OWNER_APPROVAL`                                                         | Named partner's real operational contacts                                           | owner                                           |
| Fee schedule                                                           | `src/modules/money/demo-finance.constants.ts` (`demo_fee_versions`)             | 5 % transaction, ৳1,000/month subscription, ৳5,000/campaign sponsorship, ৳2,000 introduction | Accountant-approved fee values in a dated `money_fee_versions` row                  | accountant                                      |
| VAT / tax configuration                                                | same file (`demo_invoice`)                                                      | `vatRateBps: 1500`, label "15% VAT (DEMO)"                                                   | Accountant-approved rate per product line                                           | accountant                                      |
| Invoice identity & numbering                                           | same file                                                                       | issuer `ScopeWise (DEMO)`, BIN `DEMO-BIN-0000000000`, 6-year retention                       | Legal issuer, BIN/VAT registration, retention years                                 | accountant                                      |
| Payment receipt / invoice templates                                    | invoice service + `demo_invoice`                                                | DEMO issuer/BIN on the generated document                                                    | Real issuer/BIN once approved                                                       | accountant                                      |
| Transaction notification templates                                     | notifications outbox templates                                                  | DEMO wording with no legal promise                                                           | Lawyer-reviewed wording                                                             | lawyer                                          |
| Financial reporting configuration                                      | admin revenue/funds screens                                                     | DEMO revenue streams and fee labels                                                          | Accountant-approved chart of revenue streams                                        | accountant                                      |
| Reconciliation configuration                                           | `src/modules/money/services/reconciliation.service.ts` (manual statement entry) | manual entry, no provider feed                                                               | Partner statement format / API import                                               | owner + engineering after the partner is chosen |
| Admin operational settings                                             | `/platform/settings`, `/payments` (readiness panel)                             | demo values marked DEMO                                                                      | Real operator settings and live activation                                          | owner                                           |

## DEMO partner agreement (template — not a contract)

```
DEMO / NOT LEGALLY VALID — development fixture only.

Partner:            DEMO_PARTNER            (real partner: TBD_OWNER_APPROVAL)
Role:               collects and holds client funds, settles/splits to agencies
KYC/AML:            delegated to the partner (TBD_LEGAL_REVIEW — must be confirmed in the signed contract)
Chargebacks:        liability TBD_OWNER_APPROVAL
Settlement:         TBD_OWNER_APPROVAL (target: next business day)
Refunds:            executed by the partner API (TBD_OWNER_APPROVAL)
Disputes:           handled per the partner contract (TBD_LEGAL_REVIEW)
Legal clearance:    TBD_LEGAL_REVIEW (reference: PAYMENT_LIVE_LEGAL_CLEARANCE_REF)
```

## DEMO marketplace payment agreement

```
DEMO ONLY — NOT LEGALLY VALID — REQUIRES PROFESSIONAL REVIEW

Parties:      DEMO_CLIENT (payer) / DEMO_AGENCY (payee) / ScopeWise (facilitator, not a party to the
              service contract) / DEMO_PARTNER (holds and moves the funds)
Subject:      a client funds a milestone into DEMO_PARTNER's custody. ScopeWise records the amount, the
              milestone and the transaction state in its own internal ledger; it never holds the money.
Amounts:      BDT only, integer minor units. The milestone amount is fixed when the milestone is agreed.
Release:      the client approves a submitted milestone (or the 14-day auto-release applies); the agency
              share is then owed to the agency less the DEMO transaction fee.
Refunds:      see the DEMO refund policy below.
Governing:    TBD_OWNER_APPROVAL (jurisdiction, venue, notice and dispute clause)
Signature:    none. This is a template, not an executed agreement.
```

## DEMO payment processing terms

```
DEMO ONLY — NOT LEGALLY VALID — REQUIRES PROFESSIONAL REVIEW

Collection:   checkout through the chosen licensed partner only. ScopeWise never stores card or wallet
              credentials; no provider token is persisted.
Currency:     BDT (ISO 4217, minor-unit exponent 2).
Settlement:   TBD_OWNER_APPROVAL (partner settlement cycle)
Fees:         see the DEMO fee schedule below; the charged version is the one in force at release.
Reversals:    a failed payout returns the balance to the agency (reversing ledger posting).
Records:      every state change writes an immutable ledger posting and an audit event.
```

## DEMO settlement and payout terms

```
DEMO ONLY — NOT LEGALLY VALID — REQUIRES PROFESSIONAL REVIEW

Settlement record: one per agency per period = agency share of released milestones in the window
                   (releasedGrossMinor) − transaction fees (feeMinor) = netReleasedMinor,
                   less payouts that left the balance in the window = closingBalanceMinor.
Payout request:    the agency asks from its wallet; the amount is capped by what the ledger says is owed.
Minimum payout:    admin setting, launch default ৳1,000 (TBD_OWNER_APPROVAL for the real figure).
Approval:          four checks must pass — agency verified, method verified, account name matches the
                   agency's business name, no open red flag. A blocked check cannot be overridden.
Payout cut-off:    TBD_OWNER_APPROVAL
Payout failure:    the money is owed to the agency again; the attempt counter is kept and staff retry.
Reconciliation:    provider reference / settlement reference recorded on the record (see below).
```

## DEMO refund policy

```
DEMO ONLY — NOT LEGALLY VALID — REQUIRES PROFESSIONAL REVIEW

Who may ask:   the client on the project, while the milestone payment is still held (not yet settled).
Amount:        full or partial, at least 1 minor unit and no more than the amount held.
One at a time:  only one refund per fund may be open (requested / approved / processing).
Decision:      staff holding the `payouts` permission approve or reject with a reason. Rejection leaves
               the milestone payment held.
Effect:        approval settles the held fund: the refunded part moves to `refund_in_transit` and the
               remainder is owed to the agency less the transaction fee. A credit note is issued.
Execution:     the partner pays the client. While the Sandbox is the only provider the step is a
               deterministic SIMULATED operation labelled DEMO_SIMULATED — it is not a real refund.
Failure:       a failed refund returns the money to the client's held balance (reversing posting).
```

## DEMO chargeback and dispute handling policy

```
DEMO ONLY — NOT LEGALLY VALID — REQUIRES PROFESSIONAL REVIEW

Chargeback liability:  TBD_OWNER_APPROVAL (partner contract term)
Chargeback fee:        TBD_OWNER_APPROVAL
Notice window:         TBD_OWNER_APPROVAL
Evidence:              scope, milestone acceptance, change requests and messages already recorded on the
                       project are the evidence set; nothing new is collected for a chargeback.
Marketplace dispute:   a disputed milestone freezes release; staff decide release / refund / split, and the
                       decision is applied to the ledger once.
Escalation contact:    DEMO_PARTNER (real contact: TBD_OWNER_APPROVAL)
```

## DEMO KYC/AML responsibility matrix

```
DEMO ONLY — NOT LEGALLY VALID — REQUIRES PROFESSIONAL REVIEW

Activity                        | Who performs it            | Status
--------------------------------|----------------------------|----------------------------
Client identity (KYC)           | DEMO_PARTNER               | TBD_LEGAL_REVIEW
Agency identity / business (KYB) | ScopeWise verification    | Implemented as a DEMO verification flow
Sanctions / PEP screening       | DEMO_PARTNER               | TBD_LEGAL_REVIEW
Suspicious activity reporting   | DEMO_PARTNER               | TBD_LEGAL_REVIEW
Payout method ownership check   | ScopeWise (staff check)    | DEMO check (name match)
Record retention                | ScopeWise (6 years, DEMO)  | TBD_LEGAL_REVIEW

Delegation is only effective when the signed partner contract says so and
PAYMENT_LIVE_KYC_DELEGATION=confirmed has been set with a real reference.
```

## DEMO fee schedule

The canonical values are `src/modules/money/demo-finance.constants.ts` (`demo_fee_versions`); nothing here
repeats a number that another surface could disagree with.

| Stream       | DEMO value    | Unit                       | Real value that must replace it      |
| ------------ | ------------- | -------------------------- | ------------------------------------ |
| Transaction  | 5 % (500 bps) | of each released milestone | Accountant-approved rate             |
| Subscription | ৳1,000        | per month                  | Accountant-approved plan price       |
| Sponsorship  | ৳5,000        | per campaign               | Accountant-approved placement fee    |
| Introduction | ৳2,000        | per introduction           | Accountant-approved introduction fee |

## DEMO VAT / tax configuration

```
DEMO ONLY — NOT LEGALLY VALID — REQUIRES PROFESSIONAL REVIEW

VAT rate:     15% (1500 bps) on the invoice lines that carry VAT
VAT label:    "15% VAT (DEMO)"
Tax modes:    Exclusive · VAT where required | Inclusive of VAT | No tax (per fee version)
Issuer:       ScopeWise (DEMO)
BIN/VAT no.:  DEMO-BIN-0000000000
Retention:    6 years
Real values are TBD_ACCOUNTANT_APPROVAL and replace these in a dated fee version or invoice config row.
```

## DEMO invoice and receipt templates

```
DEMO ONLY — NOT LEGALLY VALID — REQUIRES PROFESSIONAL REVIEW

MILESTONE INVOICE  (DEMO template)
  Issuer:      ScopeWise (DEMO) — BIN DEMO-BIN-0000000000
  Number:      <sequence>            (per kind and year, allocated in the issuing transaction)
  Billed to:   <client>
  Purpose:     Milestone <n> of <project>
  Amount:      ৳<amount>              (integer minor units, BDT)
  VAT:         <15% VAT (DEMO) or none, per the fee version in force>
  Total:       ৳<total>
  Status:      paid (sandbox: no money received)

CREDIT NOTE        (DEMO template)
  Issuer / number / billed to as above, referencing the refund it cancels.
  Amount is the refunded amount. A credit note is issued when a dispute settlement produces a refund.

RECEIPT            (DEMO template)
  "DEMO receipt — this is not evidence of payment. No funds were received."
```

## DEMO payment notification templates

```
DEMO ONLY — NOT LEGALLY VALID — REQUIRES PROFESSIONAL REVIEW

Payment started   "Your payment checkout was started. This is a Sandbox test — no real money moves."
Payment verified  "Your Sandbox payment was verified. Test only, no real money was received."
Payment failed    "The payment did not complete. You can try again."
Refund requested  "We have your refund request and will review it."
Refund approved   "Your refund request was approved. The refund is being processed."
Refund rejected   "Your refund request was not approved. Your milestone payment is still held."
Refund done       "Your refund was processed. This is a DEMO simulation. No real money was returned."
Payout approved   "Your withdrawal was approved."
Payout paid       "Your withdrawal was processed. This is a DEMO simulation. No bank transfer was made."
Payout failed     "Your withdrawal could not be completed. The balance is yours again."
Subscription      "Your subscription payment was recorded. This is a DEMO sandbox payment. No real money
                   was charged and no paid entitlement was granted."
Sponsorship       "Your sponsorship payment was recorded. This is a DEMO sandbox payment."

No template promises a legal outcome, a date, or a charge that the provider cannot make.
```

## DEMO reconciliation operating procedure

```
DEMO ONLY — NOT LEGALLY VALID — REQUIRES PROFESSIONAL REVIEW

1. Daily job: one reconciliation run per Dhaka day compares the recorded partner statement balance with
   the ledger's `partner_cash`. With no statement it records `no_statement` — never "ok".
2. Statement import (provider-neutral CSV contract):
     provider_ref,order_id,amount_minor,currency,status,occurred_at
   Development fixtures are synthetic Sandbox statements and are stored flagged `synthetic`.
3. Every row is validated, de-duplicated by `provider + provider_ref` and matched to the internal
   payment intents. States: matched | unmatched | mismatch | duplicate | invalid.
4. A re-import is safe: the same rows become `duplicate` and are never matched twice.
5. Finance reviews each unmatched or mismatched row by hand and records a note; the state never changes.
6. A ledger discrepancy (expected cash ≠ statement balance) stays open and alerts the `revenue` holders
   until it is resolved with a note.
7. Settlements carry a reconciliation reference (`DEMO_SIMULATED-SETTLE-…`) so a future partner
   statement can be tied to the record it corresponds to.
```

## DEMO admin payment operations procedure

```
DEMO ONLY — NOT LEGALLY VALID — REQUIRES PROFESSIONAL REVIEW

Permission split: `revenue` (finance, admin) may VIEW every screen. `payouts` (admin only) performs every
                  action that moves money state. No action can be overridden when a check blocks.
1. Refunds:  Funds → Refunds. Approve (settles the held fund) or reject with a reason; then execute —
             labelled DEMO_SIMULATED — or mark failed to return the money to the client.
2. Payouts:  Funds → Payouts. Approve (four checks must pass), reject, ask the agency, then execute —
             labelled DEMO_SIMULATED — or fail and retry from review.
3. Settlements: Funds → Settlements. Create one record per agency per period, confirm or void it.
4. Statements: Funds → Statements. Import the CSV, review unmatched/mismatched rows.
5. Payments: Payments. Sandbox-labelled intents, subscription periods and sponsorship collections, plus
             the live-readiness panel naming the seven prerequisites still missing.
6. Every action writes an audit event; every money action is idempotent through its command key.
```

## Rules for using these fixtures

- Never present a demo value as a real fee, a real tax rate, a real invoice identity or a real partner.
- Never copy a demo value into `PAYMENT_LIVE_*` — those variables take a reference to a real document.
- The canonical DEMO constants are the only source of fee/invoice demo values; do not duplicate them in
  another module (one surface must never disagree with another).
- When the real value arrives, replace it in the single canonical source and record the effective date; do
  not recalculate historical transactions.

## Simulations and their labels

No provider in this system can refund or pay out. The ShurjoPay public Sandbox exposes no refund operation,
no payout operation and no recurring charge, so every one of those steps runs through a deterministic
simulation that is always labelled with the single shared `DEMO_SIMULATED` string
(`src/modules/money/money.constants.ts`).

| Operation            | Interface                                     | What it posts to the ledger          | Label / reference                  |
| -------------------- | --------------------------------------------- | ------------------------------------ | ---------------------------------- |
| Refund execution     | `RefundService.executeSimulated`              | `refund_in_transit` → `partner_cash` | `DEMO_SIMULATED-REFUND-<refundId>` |
| Payout execution     | `payout-provider.ts` (`PayoutProvider` port)  | `payout_in_transit` → `partner_cash` | `DEMO_SIMULATED-PAYOUT-<payoutId>` |
| Settlement reference | `SettlementService`                           | none (a calculation and a record)    | `DEMO_SIMULATED-SETTLE-<hash>`     |
| Statement import     | `StatementImportService` (synthetic fixtures) | none (a read-and-match only)         | stored `synthetic: true`           |

A simulated action never claims that money moved: the API returns `simulated: true` with the label, the
customer notice says so in words, and no screen shows a real-transfer status.
