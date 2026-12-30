# Payment live activation checklist (D-M14-01, conditional)

Status: **live money is disabled.** All gates below are implemented and tested; none is satisfied.
Owner decision D-M14-01 (2026-12-29) approves the business **model** only: a licensed Bangladeshi payment
partner collects, holds and settles/splits to agencies, KYC/AML is delegated only where the partner contract
confirms it, ScopeWise keeps its internal ledger and transaction state, and the partner — not a ScopeWise-owned
account — holds and moves client funds. The approval's condition, verbatim: **"written legal clearance and
partner contract first."**

## 1. What the gate does

`paymentLiveReadiness()` (`src/modules/money/services/payment-live-readiness.ts`) returns a list of seven
checks, the id of the one activated provider and one boolean, `liveAuthorized`. Every check is an
**attestation reference** in configuration — never a credential, never `NODE_ENV=production`, never a demo
document.

| Check id                           | Owner      | Satisfied by                               | Satisfied today? |
| ---------------------------------- | ---------- | ------------------------------------------ | ---------------- |
| `partner_contract_signed`          | legal      | `PAYMENT_LIVE_PARTNER_CONTRACT_REF`        | No               |
| `legal_clearance_written`          | legal      | `PAYMENT_LIVE_LEGAL_CLEARANCE_REF`         | No               |
| `kyc_aml_responsibility_confirmed` | legal      | `PAYMENT_LIVE_KYC_DELEGATION=confirmed`    | No               |
| `fees_approved`                    | accountant | `PAYMENT_LIVE_FEES_APPROVED_REF`           | No               |
| `invoice_config_approved`          | accountant | `PAYMENT_LIVE_INVOICE_CONFIG_APPROVED_REF` | No               |
| `live_provider_selected`           | owner      | `PAYMENT_LIVE_PROVIDER`                    | No               |
| `owner_live_activation`            | owner      | `PAYMENT_LIVE_ACTIVATION=enabled`          | No               |

`PAYMENT_LIVE_ACTIVATION=enabled` is refused at boot unless every other reference is set, so the system
cannot be put into a half-configured live state.

## 2. What the gate controls

1. **`PaymentProviderRegistry`** — a `sandbox` adapter is always allowed (it can never create funds, ledger
   entries or invoices). A `live` adapter is allowed only when `liveAuthorized` is true **and** the provider id
   equals `activatedProviderId`. Otherwise it is excluded from `enabled()` / `summaries()` / default
   selection, `resolveForInitiation` answers `live_not_authorized` and `resolveForIntent` returns `null`
   (the service answers 503 "Live payments are not enabled.").
2. **`PaymentSettlementService`** — after a payment is verified, the bridge settles it into the ledger
   (`moneyService.recordFunding`, partner reference `payment:<provider>:<providerOrderId>`). A sandbox intent
   returns `sandbox_only` and never writes; a live intent returns `not_authorized` while the gate is blocked
   and settles only when `liveAuthorized` is true for that provider.
3. **`GET /api/v1/staff/payments`** — returns `readiness`, the registered `providers` and the stored
   `payments` so the admin screen shows exactly which prerequisites are missing instead of a generic state.

## 3. Activation procedure (only after every prerequisite exists)

1. Obtain the signed partner contract, the written legal clearance, the accountant's fee values and invoice
   identity. Record each as a stable reference (document id or filing reference, never a copy of the
   document).
2. Implement and review the live adapter for the named partner with the onboarding guide
   (`payment-provider-onboarding.md`) — signature verification, replay/ordering, KYC delegation, settlement
   and payout capability, reconciliation statement format.
3. Set `PAYMENT_LIVE_PROVIDER`, the five attestation references and `PAYMENT_LIVE_KYC_DELEGATION=confirmed`.
4. Only then set `PAYMENT_LIVE_ACTIVATION=enabled`. Boot fails if anything is missing.
5. Verify: `GET /api/v1/staff/payments` shows `readiness.status = "ready"`, a verified live payment settles
   exactly once, the ledger still balances (`partner_cash` = client-held + agency-owed + fees + in-transit),
   and reconciliation accepts a real provider statement.
6. Keep the sandbox path working for local development; `PAYMENT_ENABLED_PROVIDERS` must list the live id.

## 4. What is deliberately not implemented

- No live adapter exists and none may be added before step 1 (`D-M14-01` condition).
- No provider is selected; the ShurjoPay **sandbox** adapter is a local testing tool and is not the licensed
  marketplace partner.
- No demo document (see `docs/demo-payment-materials.md`) satisfies any check; demo material is labelled
  `DEMO_ONLY` / `TBD_*` and cannot be turned into an attestation by configuration alone — the reference must
  be a real document.
- **Real** refund/payout execution through a partner API remains blocked on the same condition (D-M14-08).
  The development workflows exist and run through deterministic simulations behind provider-neutral ports
  (`payout-provider.ts`, `RefundService.executeSimulated`), each labelled `DEMO_SIMULATED`; a simulated action
  never claims that money moved. A real partner statement format is likewise still blocked: the CSV contract in
  `statement-import.service.ts` is provider-neutral and its fixtures are synthetic.

## 5. Tests that pin the behaviour

- `tests/unit/payment-live-readiness.test.ts` — every missing check is reported with its owner; a single
  missing prerequisite blocks; blank strings are not attestations.
- `tests/unit/payment-provider-registry.test.ts` — a live adapter is excluded and fails closed with
  `live_not_authorized`; it resolves only when the gate names that exact provider.
- `tests/unit/payment-settlement.service.test.ts` — sandbox never settles; an unverified intent never
  settles; a live intent stays unsettled while the gate is blocked; it settles once the gate is open with a
  deterministic partner reference.
- `tests/unit/env-schema.test.ts` — `SP_*` refused in production; `PAYMENT_LIVE_ACTIVATION` requires the
  full set.
