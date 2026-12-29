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

## Rules for using these fixtures

- Never present a demo value as a real fee, a real tax rate, a real invoice identity or a real partner.
- Never copy a demo value into `PAYMENT_LIVE_*` — those variables take a reference to a real document.
- The canonical DEMO constants are the only source of fee/invoice demo values; do not duplicate them in
  another module (one surface must never disagree with another).
- When the real value arrives, replace it in the single canonical source and record the effective date; do
  not recalculate historical transactions.
