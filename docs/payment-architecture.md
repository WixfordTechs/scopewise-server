# Payment architecture (provider-neutral boundary)

Status: **implemented locally for sandbox verification.** The funds-holding **model is approved, conditionally**:
`D-M14-01` (= `X-FIN-01` / `M14-T01` / `R6-01`), owner 2026-12-29, option A, condition _"written legal clearance
and partner contract first"_ (`PRODUCT_DECISIONS.md` Part AB). No partner is selected, no partner contract is
signed or verified, no written legal clearance exists and **no live payment is authorised**. This document
describes the provider-neutral payment boundary and the current ShurjoPay sandbox adapter. It does **not** change
`PRODUCT_DECISIONS.md`, authorize live money movement, or claim that a verified sandbox payment is a real payment.

Related documents:

- Provider onboarding: [`payment-provider-onboarding.md`](./payment-provider-onboarding.md)
- Coupling audit / isolation map: [`payment-coupling-list.md`](./payment-coupling-list.md)
- Current ShurjoPay sandbox adapter and verified observations: [`shurjopay-sandbox.md`](./shurjopay-sandbox.md)
- Ledger and sandbox boundary: [`ledger-design.md`](./ledger-design.md)

## 1. Boundary and product status

| Area                                        | Status                               | What exists                                                                                                                         | What is explicitly not present                                                                  |
| ------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Provider abstraction                        | **IMPLEMENTED**                      | `PaymentProvider` interface, normalized results/errors, capabilities, configuration-driven registry                                 | Provider SDK types in core services/routes                                                      |
| Provider selection                          | **IMPLEMENTED**                      | `PAYMENT_ENABLED_PROVIDERS`, `PAYMENT_DEFAULT_PROVIDER`, deterministic single-provider default, safe failure for ambiguous defaults | Silent fallback to an unconfigured provider                                                     |
| ShurjoPay sandbox adapter                   | **IMPLEMENTED (LOCAL TESTING ONLY)** | Official `shurjopay@0.12.1` adapter behind `PaymentProvider`; sandbox-only env group rejected in production                         | Live credentials/endpoint, live payment capture                                                 |
| Payment intent domain model                 | **IMPLEMENTED (SANDBOX RECORD)**     | Provider-neutral `money_payment_intents` with provider/environment/status/reference fields and unique constraints                   | Funds, ledger entries, invoices, paid entitlements, milestone funding from sandbox verification |
| Customer API and web return                 | **IMPLEMENTED**                      | Provider-neutral API helpers/routes and generic `/payments/return/[provider]` boundary with per-provider query parser               | Browser-claimed success, provider-specific SDK in the web app                                   |
| Webhook/callback processing                 | **PARTIAL / NOT IMPLEMENTED**        | Reusable browser-return boundary; capability flag honestly reports `webhooks: false` for ShurjoPay                                  | Invented provider webhooks, unsigned callbacks, server-to-server callback route                 |
| Live provider adapter / live funds movement | **BLOCKED**                          | Ready seam for a future adapter                                                                                                     | Live money movement, escrow, split settlement, payouts, withdrawals, live subscription billing  |

The launch currency decision remains **BDT only** (`X-FIN-04`). Amounts are integer minor units (poisha) and are
never floats; the provider layer currently types `currency` as `"BDT"` and declares supported currencies in
`capabilities.currencies`. Changing currency is an owner/product decision, not an adapter detail.

## 2. Layers

```
Customer web (BFF, browser never calls API directly)
  features/market/payments.ts            provider-neutral API helpers
  features/market/PaymentReturn.tsx      generic return/status UI
  features/market/payment-returns.ts     per-provider query parser only (locator, never success)
        │ same-origin /api/market proxy
        ▼
Server customer routes / endpoint contracts (market.customer.routes.ts, market.endpoints.ts)
  GET  /api/v1/auth/market/projects/{id}/payments
  POST /api/v1/auth/market/milestones/{id}/payments          { provider?: string }
  POST /api/v1/auth/market/payments/verify                   { providerOrderId, provider? }
  POST /api/v1/auth/market/payments/{provider}/verify        { providerOrderId }
        │
        ▼
PaymentService (provider-neutral orchestration; no SDK import)
        │  resolves via registry / persisted intent
        ▼
PaymentProviderRegistry (configuration-driven selected provider)
        │  adapter registration and selection
        ▼
PaymentProvider adapter (e.g. providers/shurjopay.provider.ts)
        │  isolates SDK/HTTP, parsing, timeouts, error normalization
        ▼
Official provider SDK / API (sandbox only for the current adapter)
```

Persistence is separate from the money ledger: `money_payment_intents` records a payment attempt; `money_funds`
and the append-only double-entry ledger remain the only real-money records. A sandbox attempt never writes to
`money_funds`, the ledger, invoices or the milestone's `fundId`.

## 3. Provider-neutral contract

Defined in `src/modules/money/services/payment-provider.ts`:

- **Inputs/results**: `PaymentInitiationRequest` and `PaymentVerificationRequest` use provider-neutral fields
  (`orderId`, `amountMinor`, `currency`, customer/contact data, client IP). Results expose
  `providerOrderId`, `checkoutUrl`, normalized status, provider reference `providerTransactionId`, payment method,
  provider code and bounded primitive metadata.
- **Normalized statuses**: `verified`, `failed`, `cancelled`, `pending`. Core code never branches on a provider's
  raw `sp_code` or status string; that parsing lives in the adapter.
- **Normalized errors**: adapters throw only the three `PaymentProviderError` subclasses:
  - `PaymentProviderUnavailableError` (timeout/network/provider outage) → API `503`;
  - `PaymentProviderMalformedResponseError` (unexpected shape/status) → API `503` during verification; initiation
    provider failure is recorded as failed and returned as `503`;
  - `PaymentProviderMismatchError` (order reference, amount, currency or transaction mismatch) → verification
    `400`; initiation is recorded as failed.
  - Error reasons are short bounded labels, never raw SDK/Axios/provider errors.
- **Capabilities**: `initiation`, `verification`, `cancellation`, `webhooks`, `currencies`, `sandboxOnly`.
  Optional `cancelPayment` is only called when `capabilities.cancellation` is true. No capability is advertised
  for behaviour the adapter has not implemented (the ShurjoPay adapter advertises `cancellation: false`,
  `webhooks: false`, `sandboxOnly: true`, `currencies: ["BDT"]`).
- **Metadata**: provider-specific extra fields are optional and limited to bounded primitive key/value data. The
  service sanitizes metadata (20 keys, key pattern, primitive values, string length cap) before persistence.

## 4. Configuration, selection and startup validation

Provider-neutral selection variables (see `environment-and-secrets.md` and `.env.example`):

| Variable                                                                  | Meaning                                                                                                                                              |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PAYMENT_ENABLED_PROVIDERS`                                               | Comma-separated allow-list of registered provider ids. Empty means every configured provider is enabled. Unknown ids fail schema validation at boot. |
| `PAYMENT_DEFAULT_PROVIDER`                                                | Explicit default for new payments. Must be enabled/listed and configured.                                                                            |
| `SP_ENDPOINT`, `SP_USERNAME`, `SP_PASSWORD`, `SP_PREFIX`, `SP_RETURN_URL` | ShurjoPay-specific sandbox namespace (see §4.1).                                                                                                     |

Selection rules in `PaymentProviderRegistry`:

1. An adapter is enabled only when `isConfigured()` is true and it is allowed by `PAYMENT_ENABLED_PROVIDERS`.
2. If `PAYMENT_DEFAULT_PROVIDER` is set, it must resolve to an enabled/configured provider; otherwise new
   initiation fails closed (`503`).
3. With no explicit default, exactly one enabled provider is selected deterministically; zero providers fail
   `503` (`no_provider`); multiple enabled providers without a default fail safely (`ambiguous_default`), never
   by arbitrary registration order.
4. A client may request another enabled provider (`{ provider }` on initiation). Unknown or disabled choices fail
   `400`; unconfigured choices fail `503`.
5. Verification ignores client success claims and resolves only the provider and environment **persisted on the
   intent**. `resolveForIntent(providerId, environment)` returns null for an unknown provider, wrong environment,
   or unconfigured adapter; a request whose `provider` does not match the intent is rejected as not found.
6. Disabling a provider only stops new initiations; an already-created intent can still be verified through its
   stored provider/environment while that adapter remains configured.

### 4.1 Provider-specific credentials and startup guards

Every provider owns a namespaced environment group (currently `SP_*` for the ShurjoPay sandbox adapter). The
schema validates the group at boot and fails closed:

- Partial `SP_*` group → boot fails (all five values must be set together).
- Any `SP_*` value under `NODE_ENV=production` → boot fails. No live ShurjoPay configuration exists through this
  namespace.
- `SP_ENDPOINT` must equal the public sandbox host `https://sandbox.shurjopayment.com`.
- `SP_RETURN_URL` must use `localhost` or `127.0.0.1` (local web return route).
- Enabling/defaulting `shurjopay` without a complete group → boot fails.
- `PAYMENT_DEFAULT_PROVIDER` must be listed in `PAYMENT_ENABLED_PROVIDERS` when that allow-list is non-empty.

Secrets stay server-side only. The web and admin apps receive no provider credentials. `pnpm env:check` validates
the whole schema and reports only safe booleans/lists (no values).

## 5. Payment intent model and lifecycle

Collection: `money_payment_intents` (`src/modules/money/models/payment-intent.model.ts`).

- Provider-neutral fields: `provider` (free string id, not a provider literal enum), `environment`
  (`sandbox` | `live`), `orderId`, `providerOrderId`, `checkoutUrl`, project/milestone/client/agency ids,
  `amountMinor`, `currency`, `status`, `providerCode`, `providerTransactionId` (legacy `bankTransactionId` remains
  readable), `providerMetadata`, `paymentMethod`, `failureReason`, timestamps.
- Statuses: `initializing → pending → verified | failed | cancelled`. A pending intent can remain pending when
  the provider reports an initiated/processing state.
- Unique constraints: `orderId` unique; partial unique `providerOrderId`; partial unique
  `verifiedKey = milestone:<milestoneId>:<environment>` so at most one sandbox intent per milestone/environment
  can be verified; indexes on `{provider, environment}` and project/milestone history.
- Transaction discipline: the durable intent is committed first; the external provider call happens **outside**
  any MongoDB transaction; the normalized answer is applied by a guarded transaction/update with audit. Provider
  failures mark the intent failed (bounded reason) and never leave a dangling "paid" state.
- Verification: the client must own the intent; the associated project, agency and milestone amount are
  re-checked against the database; provider response fields (`providerOrderId`, merchant `orderId`, amount,
  currency, status code) are validated by the adapter and the service. Terminal repeated verification returns the
  stored state idempotently without calling the provider again.
- Sandbox invariant: `PaymentView` always carries `sandbox: true` and `realMoneyReceived: false`. Sandbox
  verification does **not** create `money_funds`, ledger entries, invoices, paid entitlements or milestone
  `fundId`, and does not unlock submission/releases/payouts. Live verification integration with the money service
  is deliberately not built while `D-M14-01` is conditional.
- Live guard (`D-M14-01`, conditional): `PaymentProviderRegistry` never authorises a live-environment adapter.
  A provider whose `environment` is not `sandbox` is excluded from `enabled()`/`summaries()`/default selection,
  `resolveForInitiation` answers `live_not_authorized` and `resolveForIntent` returns `null`, so the service
  refuses it with a 503 ("Live payments are not enabled.") before any database work. The rule lives in one
  place (`isAuthorized` in `payment-provider-registry.ts`); it names no provider and is covered by
  `tests/unit/payment-provider-registry.test.ts` and `tests/unit/payment-service-live-guard.test.ts`.

- Payment → money bridge: after a payment is verified, `PaymentSettlementService` decides whether it becomes
  a fund. A sandbox intent never settles; a live intent settles only when the live gate
  (`paymentLiveReadiness()`, see `payment-live-activation.md`) is open for that provider, and it records the
  fund with the deterministic reference `payment:<provider>:<providerOrderId>` so a replayed verification
  cannot fund twice. Today the gate is blocked, so the bridge is a no-op that reports `not_authorized`.
- Admin visibility: `GET /api/v1/staff/payments` returns the readiness report, the registered providers and
  the stored payment intents (sandbox records labelled), so the console shows the real state instead of a
  placeholder.

Audit events (bounded allow-listed metadata, no credentials/tokens/card data): `money.payment_requested`,
`money.payment_initiated`, `money.payment_verified`, `money.payment_failed`, `money.payment_cancelled`,
`money.payment_verification_failed`.

## 6. Customer API contract

All endpoints require the customer session (server BFF/proxy) and are under `/api/v1/auth/market`:

- `GET /projects/{id}/payments` — project client or agency may read. Returns
  `{ providers: ProviderSummary[], defaultProviderId, agreementLocked, payments: PaymentView[] }`. Provider
  summaries expose id, display name, environment, configured, isDefault and capabilities. `checkoutUrl` is
  included only to the client while pending; history is bounded to the latest 50 rows.
- `POST /milestones/{id}/payments` — strict optional body `{ provider?: string }`; client only. Eligibility is
  server-authoritative: published project with hired agency, accepted milestone plan, locked agreement,
  milestone `in_progress`, unfunded (no `money_funds` row/`fundId`), not disputed. Wrong client/milestone is 404.
  Repeated POST while a pending checkout exists returns the same intent/checkout URL without calling the
  provider again; concurrent `initializing` requests conflict.
- `POST /payments/verify` — strict body `{ providerOrderId, provider? }`; client owner only. The provider is
  resolved from the persisted intent (the optional `provider` must match if sent). Browser query parameters
  other than the locator are never trusted as success.
- `POST /payments/{provider}/verify` — provider-qualified compatibility form of the same verification; a
  mismatched provider is 404. The generic route is the primary web/API path.

## 7. Return/callback boundary

ShurjoPay redirects the browser back to the configured local return URL with a query reference (for this adapter
`?order_id=<providerOrderId>`). The web boundary is split deliberately:

- `src/app/payments/return/[provider]/page.tsx` is the generic route; it parses only the provider-specific
  locator through `src/features/market/payment-returns.ts`, then renders the provider-neutral
  `PaymentReturn.tsx`.
- `src/app/payments/shurjopay/return/page.tsx` remains as a compatibility alias for the original sandbox URL.
- The return UI calls the server verification endpoint and displays pending/verified/failed/cancelled with
  explicit **sandbox test only / no real money received** wording. `?order_id=` is only a locator; it is never
  treated as proof of payment.
- Per-provider query parsing is isolated in `payment-returns.ts`. Adding a provider adds a parser there and a
  return URL pointing at `/payments/return/<provider>`.
- **No server-to-server webhook route is implemented for ShurjoPay.** Its adapter declares `webhooks: false`.
  If a future provider requires signed callbacks, that is a separate approved design (signature verification on
  the raw body, timestamp/replay protection, idempotent event processing, event secret namespace, audit and
  observability) and must not be invented inside the adapter onboarding or by trusting browser query data.

## 8. Security and isolation invariants

- No provider SDK, credentials or tokens appear in core payment service/routes/schemas/models, web, or admin.
- Provider credentials are server-only environment variables; no credential/token/checkout URL is logged or
  returned in error details. Provider metadata is sanitized and bounded.
- The server is authoritative for amount, currency, customer ownership, project/milestone state and verification;
  client body/provider selection cannot bypass eligibility.
- Sandbox configuration is rejected in production and the sandbox adapter cannot reach a live host. Sandbox
  records are visibly marked and cannot create real-money state.
- Dependency isolation is enforced by source-scanning regression tests in
  `tests/unit/payment-provider-registry.test.ts`; see the coupling map in
  [`payment-coupling-list.md`](./payment-coupling-list.md).

## 8.1 Development-mode financial workflows (payment sprint 2)

Everything below is **development mode**: it runs in the Sandbox and through deterministic simulations, and
nothing in it can move real money. Every simulation carries the one shared label `DEMO_SIMULATED`
(`money.constants.ts`).

| Workflow                        | Service                                    | Data                                              | Staff routes                                                                                                      | Customer routes                                                                                            |
| ------------------------------- | ------------------------------------------ | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Refunds (F-06)                  | `refund.service.ts`                        | `money_refunds`                                   | `GET /funds/refunds`, `POST /funds/refunds/{id}/approve\|reject\|confirm\|fail`                                   | `POST /market/milestones/{id}/refund-requests`, `GET /market/refunds`, `GET /market/projects/{id}/refunds` |
| Settlements (F-08)              | `settlement.service.ts`                    | `money_settlements`                               | `GET /settlements`, `POST /settlements`, `POST /settlements/{id}/confirm\|void`                                   | —                                                                                                          |
| Payouts (F-07)                  | `payout.service.ts` + `payout-provider.ts` | `money_payouts`                                   | `POST /funds/payouts/{id}/paid\|fail\|retry`                                                                      | `GET /market/wallet`, `POST /market/withdrawals`                                                           |
| Statement import (F-11)         | `statement-import.service.ts`              | `money_statement_imports`, `money_statement_rows` | `GET /statements`, `POST /statements/import`, `GET /statements/{id}`, `POST /statements/{id}/rows/{rowId}/review` | —                                                                                                          |
| Subscription collection (R6-09) | `subscription-billing.service.ts`          | `money_subscriptions`                             | `GET /staff/payments`                                                                                             | `GET /market/subscription`, `POST /market/subscription/payments`                                           |
| Sponsorship collection (M-04)   | `sponsorship-billing.service.ts`           | `sponsorship_campaigns.payment*`                  | `GET /staff/payments`                                                                                             | `POST /market/sponsorship/payments`                                                                        |

### Refund state machine

`requested → approved → processing → done`, with `requested → rejected` and `processing → failed` as the other
allowed edges (`refund_state_machine` in `money.constants.ts`, enforced in one place). A dispute refund is
created straight into `processing` because the money is already in `refund_in_transit`; a client request starts
`requested`. Approving a request settles the held fund in the same transaction (`settleForRefundRequest`), which
links the request instead of creating a second refund, and issues the credit note. One open refund per fund is
enforced by a partial unique index, so a duplicate request is a 409. A failed refund returns the money to the
client's held balance with a reversing posting.

### Settlement records

A settlement is calculated from immutable facts: the fund release snapshots for the period (agency share and
fee) and the ledger (`agency_owed` debits for payouts, closing balance). `settlementKey` is
`settle:<agencyId>:<start>:<end>`, unique, so re-running a period returns the stored record. `providerRef` is a
deterministic simulated reconciliation reference (`DEMO_SIMULATED-SETTLE-<hash>`) — a placeholder for the
partner reference a real statement would carry, not a bank statement.

### Payout port

`payout-provider.ts` defines `PayoutProvider` with explicit capabilities. The only implementation is
`SimulatedPayoutProvider` (`realTransfer: false`, `sandboxOnly: true`) which returns a deterministic reference
`DEMO_SIMULATED-PAYOUT-<payoutId>`. The payout state machine is unchanged (`review → sent → paid | failed`,
`rejected` final); a failure reverses the send so the agency is owed again, and `retry` returns a failed payout
to review while keeping the attempt counter.

### Payment triggers for subscription and sponsorship

One intent flow serves three subjects, named by `subjectKey`
(`milestone:<id>` | `subscription:<agencyId>:<periodStart>` | `sponsorship:<campaignId>`). Verification resolves
the business record by kind (`stillMatches`) and the `verifiedKey` stays the partial unique key, so at most one
verified attempt exists per subject. After verification, `payment-verify.service.ts` applies the intent to the
subscription period or the campaign. **Provider capability boundary:** the ShurjoPay Sandbox has no recurring
charge, so subscription collection is manual per period; there is no schedule, mandate or automatic charge.
A sandbox verification marks the period `sandbox_paid` and leaves the subscription `pending_payment` — it grants
no paid entitlement (D4 still governs the gate).

### Provider statement import

Provider-neutral CSV contract (`statement_columns`):
`provider_ref,order_id,amount_minor,currency,status,occurred_at`. No real ShurjoPay statement format is
claimed or parsed. A file is rejected as a whole when the header does not match; otherwise every row is
validated, de-duplicated by `provider + provider_ref` (across files too) and matched to the internal payment
intents: `matched | unmatched | mismatch | duplicate | invalid`, with a bounded reason. Re-importing the same
file marks the rows `duplicate` and matches nothing twice. Finance reviews flagged rows by hand; the review
adds a note and never rewrites the state.

## 8.2 Browser-level verification (Sprint 6)

Two real-browser suites cover the money journeys against a real API on a throwaway replica set. Neither touches
a developer database, a development port or real money.

| Suite                                                    | Command                                                           | What it proves                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scopewise-web` `e2e/fullstack/payments-sandbox.spec.ts` | `E2E_FULLSTACK=1 E2E_PAYMENT_SANDBOX=1 pnpm exec playwright test` | The customer journey: sign in, **Pay sandbox (test only)** → the server creates a real ShurjoPay Sandbox intent and the browser is redirected to the sandbox checkout → the app's own return route verifies the order → an unpaid order stays `pending` (never verified) → re-verification is idempotent → the attempt is visible in the project → no fund, no ledger entry, no invoice. |
| `scopewise-admin` `tests/e2e-money/money.spec.ts`        | `pnpm e2e:money`                                                  | Staff approve + execute a client refund (`DEMO_SIMULATED`), and a payout runs send → fail → retry → send → paid, asserting the ledger keys (`…:sent`, `…:failed`, `…:sent:1`, `…:paid:1`), `agency_owed`/`payout_in_transit`, ledger integrity and that the same balance cannot be paid twice.                                                                                           |

**Sandbox boundary.** The public Sandbox checkout page needs a person to complete a payment, so the browser suite
stops at that boundary: the redirect is asserted (the checkout URL is real and carries the sandbox token) and the
external page is never loaded. The paid path stays covered by the deterministic provider suites
(`tests/db/shurjopay-payment.db.test.ts`, `tests/db/subscription-sponsorship-payment.db.test.ts`). No provider
answer is fabricated and no frontend state is written to look paid.

**Defect this found.** The Admin console sent bodyless `POST`s for the empty-body money commands
(`/funds/payouts/{id}/send`, `…/paid`, `…/ask`, refund confirm), which the API's strict `emptyBodySchema` refuses
with 400 — so every one of those buttons failed in the console while the server suite stayed green. The shared
staff caller now always sends a JSON body on a write (`src/lib/staff-api-call.ts`), with a contract test in
`src/features/live-adapters.contract.test.ts`.

### 8.3 Subscription and sponsorship collection (Sprint 7)

| Suite                                                         | Command                                                                        | What it proves                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scopewise-web` `e2e/fullstack/payments-subscription.spec.ts` | `E2E_FULLSTACK=1 E2E_PAYMENT_PROVIDER=deterministic pnpm exec playwright test` | The agency's period: the server quotes the price before a row exists, the checkout redirect is real, an unpaid order stays `pending` and the period stays `unpaid`, re-verification is idempotent (one intent), and **only a server-verified order** marks the period `sandbox_paid` while the subscription stays `pending_payment` and no paid entitlement is granted. A failed verification grants nothing and a fresh attempt is allowed. |
| `scopewise-web` `e2e/fullstack/payments-sponsorship.spec.ts`  | `E2E_FULLSTACK=1 E2E_PAYMENT_PROVIDER=deterministic pnpm exec playwright test` | The agency applies through the real form, the campaign appears with its placement fee, the checkout is priced by the server at start time (`500_000`), the campaign stays `unpaid` while the order is pending, a duplicate verification is idempotent, a verified order marks it `paid` with `paymentSandbox: true`, and a paid campaign refuses a second checkout (409).                                                                    |

**How a browser reaches a verified payment.** The Sandbox checkout needs a person, so the harness opts into a
deterministic provider double (`scripts/e2e-server.ts`, `E2E_PAYMENT_PROVIDER=deterministic`; it refuses
production). Its verification outcome comes from a test-only `e2e_payment_directives` collection that only the
fixture script writes — **no application route can set it** — and it names itself in the Admin provider list, so a
staff member can tell it from a real sandbox order. Both flows still assert the real redirect, the real return
route and the real intent rows.

**Entitlement rules these runs pin.** A sandbox verification never activates a paid subscription
(`paymentStatus` goes to `sandbox_paid`, `status` stays `pending_payment`, `paidEntitlement` stays false) and
never recognises revenue; a sponsorship campaign is marked `paid` with `paymentSandbox: true` only after a
verified order, and only once.

**Defect this found.** `GET /market/subscription` reported `amountMinor: null` until a period row existed, and the
row is created by the checkout itself — so the agency screen's start button was disabled for every agency that had
not paid yet and the first payment could never begin. `subscriptionBillingService.status()` now quotes the price
in force when no row exists (`quotedPrice`), and a regression test covers both the quote and the row snapshot.

---

## 9. Parked / blocked work (not implemented here)

- Live payment provider selection, live credentials/endpoint, partner contract and written legal advice —
  **BLOCKED** on the `D-M14-01` condition ("written legal clearance and partner contract first"). The approved
  **model** (option A: a licensed partner collects, holds and splits; ScopeWise keeps the ledger; the partner,
  not a ScopeWise-owned account, holds and moves client funds) is recorded in `PRODUCT_DECISIONS.md` Part AB;
  no partner is named and no live adapter exists.
- Live payment initiation/verification and webhook processing — **BLOCKED** behind that decision.
- Real milestone funding, ledger/fund posting from a payment, invoices/receipts for payments, subscription
  billing, payouts/withdrawals/split settlement — **BLOCKED/PARKED**; sandbox never touches them.
- Cash-out/provider cancellation for ShurjoPay — **PARKED** (capability `cancellation: false`; hosted checkout
  handles browser cancellation).
- Provider-specific return parser for any second provider — **not added**; no second gateway is registered
  merely for demonstration.
