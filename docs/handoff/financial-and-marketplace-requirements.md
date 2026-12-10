# Financial and Marketplace Requirements

Legend: see [README.md](./README.md). **LEGAL / COMMERCIAL APPROVAL REQUIRED for every monetary rule.**
This document lists _requirements the backend will have to meet_. It does not select a payment provider, define
a fee, or approve a number.

## 1. Values in the prototype that are **not** approved (VERIFIED, unapproved)

No repository contains an approval record for any of these. They appear only as illustrative copy.

| Value                                                          | Where it appears                                                                                                       | Treat as                                                                                  |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Verified agency subscription **$10/month**                     | `PricingSection.tsx`; `policy-reader/content.ts` (fees → Subscription); agency step 0 "Start subscription · $10/month" | Unapproved                                                                                |
| Sponsored placement **$20/month**                              | same                                                                                                                   | Unapproved                                                                                |
| Introduction fee **$5** per approved introduction              | same (fees → Introduction)                                                                                             | Unapproved                                                                                |
| Transaction fee **1%** of each released milestone              | `PricingSection.tsx`, `content.ts`, `AgencySteps.tsx` ("1% via ScopeWise"), `WorkspacePages.tsx`                       | Unapproved                                                                                |
| **14-day auto-release / auto-approval**                        | `DeliverySection.tsx`, `ClientSteps.tsx` ("14-day auto-approval")                                                      | Unapproved                                                                                |
| Client-money account "kept apart", ScopeWise "holds the money" | `policy-reader/content.ts`, `DeliverySection.tsx`                                                                      | **Claims about a regulated arrangement — Legal must confirm before any real money flows** |
| Quick Estimate `HOURLY_RATE = 35` and per-feature hour ranges  | `quick-estimate/lib/estimate-rules.ts`                                                                                 | Demo values                                                                               |

Every one of these screens carries a disclosure ("Illustrative · not live", "no money moves"). Those disclosures stay until
the corresponding feature is real and approved.

## 2. Requirement areas

Status column: **R** = requirement the backend must satisfy; **D** = decision still open (owner in brackets).

| Area                                                  | Requirement                                                                                                                                                                                        | Status                                 |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Authority                                             | All amounts, fees, taxes, FX and totals are computed on the server from stored, versioned configuration. Request bodies never carry a monetary total or fee.                                       | R                                      |
| Money type                                            | Integer minor units + ISO-4217 currency; no floating point; rounding rule documented per fee.                                                                                                      | R · D rounding rule [Finance]          |
| Fee configuration                                     | Fees are versioned; historical records keep the version used ("Fees are versioned… past records stay as they were" — `content.ts`). Admin "Fees" edits create a new version, never mutate history. | R · D values [Legal/Commercial]        |
| Milestone funding                                     | Funding a milestone creates a payment intent with a server-generated amount; state machine e.g. `pending → funded → (released                                                                      | refunded                               | disputed)` — **states are PROPOSED, NOT APPROVED**. | R · D states [Product + Finance] |
| Payment state transitions                             | Each transition is an explicit command, validated against current state, recorded in an append-only history. Illegal transitions return a documented error.                                        | R                                      |
| Ledger                                                | Double-entry (or equivalent) immutable ledger entries per money movement; balances derived, never stored as the only truth.                                                                        | R · D model [Finance]                  |
| Agency payout                                         | Release → payout lifecycle with provider confirmation; payout destination verification.                                                                                                            | R · D provider and KYC [Legal/Finance] |
| Refunds                                               | Full/partial refund rules, effect on fees ("No fee on money refunded to a client" is draft copy).                                                                                                  | R · D [Legal/Commercial]               |
| Platform fee                                          | Calculated at release; recorded as a separate ledger line.                                                                                                                                         | R · D value                            |
| Sponsorship fee                                       | Subscription-like recurring charge; entitlement flag changes ranking _disclosure_, never the fit score ("Paid placement never changes the fit score" — homepage claim).                            | R · D [Legal on claim]                 |
| Introduction fee                                      | Charged once per approved introduction; never for views; never twice. Needs an idempotent introduction record.                                                                                     | R · D value/trigger                    |
| Disputes                                              | Dispute opens → funds frozen → staff decision ("ScopeWise staff decide" — draft copy) → release/refund. Decision authority and evidence rules are undefined.                                       | R · D [Legal + Operations]             |
| Payment release                                       | By client approval; auto-release timer (14 days is unapproved); manual release by staff only under approved RBAC.                                                                                  | R · D                                  |
| Idempotency                                           | Every funding/release/refund/payout/introduction/subscription command takes an idempotency key; same key + same payload ⇒ same result; same key + different payload ⇒ explicit error.              | R                                      |
| Transaction safety                                    | State change + ledger entries + audit event + idempotency record in **one MongoDB transaction** (production topology is verified to support transactions at startup).                              | R                                      |
| Audit trail                                           | Who/what/when/before/after for every money-affecting action; allow-listed metadata only (AUDIT-04/05 `PROPOSED`).                                                                                  | R                                      |
| Reconciliation                                        | Periodic job comparing provider reports with the ledger; discrepancy queue for Finance.                                                                                                            | R · D cadence/owner                    |
| Provider webhooks                                     | Signature verification, replay protection, ordered/at-least-once handling.                                                                                                                         | R · D provider                         |
| Tax / invoicing                                       | Not addressed anywhere in the repositories.                                                                                                                                                        | **MISSING INFORMATION**                |
| Compliance (KYC/AML, client-money rules, chargebacks) | Not addressed anywhere. "Processor, FX and chargeback fees are separate, and who pays them is shown before checkout" is draft copy.                                                                | **MISSING INFORMATION** · LEGAL        |
| Currencies                                            | Agency quote has a `currency` field in the prototype; supported set undefined.                                                                                                                     | D                                      |

## 3. Marketplace requirements

| Area               | Requirement                                                                                                                                                                                                                                                                | Status                          |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Eligibility        | Server evaluates "eligibility" shown in Find projects (verified, subscription state, NDA, region).                                                                                                                                                                         | R · D rules                     |
| Ranking            | Deterministic server-side fit score. The homepage illustrates six weighted factors (Tech stack 25, Domain 20, Budget 20, Timeline & capacity 15, Timezone & language 10, Reviews & response 10 — `RankingSection.tsx`). **These weights are illustrative and unapproved.** | R · D weights [Product + Legal] |
| Ranking disclosure | Sponsored vs. best-match labels must be derived from data; ranking explanation text is a draft policy reader.                                                                                                                                                              | LEGAL                           |
| Bids               | Bid validated against project state, agency eligibility, and estimate deviation (the UI shows "deviation").                                                                                                                                                                | R · D                           |
| Contact unlock     | Contact details hidden until the client approves; ties to the introduction fee.                                                                                                                                                                                            | R · D                           |
| Reviews            | Only after a completed, funded engagement; moderation workflow.                                                                                                                                                                                                            | R · D                           |

## 4. Explicit non-goals for the next phase

No payment processing, no money movement, no ledger writes, no payout, no provider SDK, no fee computation endpoint
until an approved financial policy and provider selection exist.
