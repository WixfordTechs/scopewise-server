# Payment provider onboarding guide

Use this guide when adding a new payment adapter to the provider-neutral payment boundary. The current
architecture and invariants are in [`payment-architecture.md`](./payment-architecture.md); the file-by-file
coupling audit is in [`payment-coupling-list.md`](./payment-coupling-list.md).

> **Gate first.** `D-M14-01` (= `X-FIN-01` / `M14-T01` / `R6-01`) was approved **conditionally** by the owner on
> 2026-12-29 (option A): the model is a licensed Bangladeshi partner that collects, holds and splits, with KYC/AML
> delegated only where the partner contract confirms it, and ScopeWise keeping its own ledger and state machines.
> The condition is _"written legal clearance and partner contract first"_ — none of which exists yet. So: do not
> add a live provider, live credentials, real money movement, webhooks or subscription billing until the partner
> is named and the legal clearance and contract are recorded. A live-environment adapter is refused by the
> registry (see `payment-architecture.md`, "Live guard"). The existing ShurjoPay adapter is **sandbox/local
> testing only** and must stay that way; it is not the selected partner. Do not add a second gateway merely as a
> demo. If onboarding another sandbox provider for evaluation, keep it clearly sandbox-only, disabled in
> production, and never claim real money received.

## 0. Prerequisites

1. Owner/product decision identifies the provider, sanctioned environment, funds-holding model, currencies and
   legal/KYC requirements. The funds-holding **model** is decided (option A, conditional — `PRODUCT_DECISIONS.md`
   Part AB); the **provider, contract and legal clearance are not**. Do not encode an invented business rule in an
   adapter, and do not treat this approval as permission to add a live adapter.
2. Keep the currency decision intact: launch is **BDT only** (`X-FIN-04`), integer minor units (poisha). A new
   currency needs an explicit owner decision, not a silent type widening.
3. Obtain official provider documentation and sandbox credentials through the owner's secret process. Never
   commit credentials, tokens, checkout URLs or raw provider payloads; never print them in logs/tests/reports.
4. Confirm provider capabilities honestly before coding: initiation, verification, cancellation, webhooks,
   supported currencies, sandbox-only vs live. Do not implement or advertise a capability the provider/SDK does
   not actually support.

## 1. Provider id and constants

- Add the lowercase provider id to `payment_provider_ids` in
  `src/modules/money/payment.constants.ts`. Ids must match `^[a-z0-9][a-z0-9_-]{0,39}$`.
- Add/reuse the environment value in `payment_environments` (`sandbox` or `live`; both already exist).
- Core payment files must not branch on this id. The id is configuration/vocabulary, not orchestration logic.

## 2. Provider credential namespace and startup validation

Every provider gets its own environment namespace (prefix) in `src/config/env/schema.ts`; never reuse another
provider's variables or generic credential names.

1. Add the provider's variables (for example `<PREFIX>_ENDPOINT`, `<PREFIX>_USERNAME`, `<PREFIX>_PASSWORD`,
   `<PREFIX>_RETURN_URL`, plus provider-specific fields) as an all-or-nothing group.
2. Validate in `superRefine`:
   - partial group fails boot;
   - host/endpoint allow-list is exact (sandbox host only for sandbox-only adapters; no arbitrary URL);
   - return URL rules match the environment (local sandbox return URL restricted to `localhost` /
     `127.0.0.1`; production requires HTTPS);
   - any sandbox-only namespace is rejected under `NODE_ENV=production`;
   - enabling/defaulting the provider in `PAYMENT_ENABLED_PROVIDERS` / `PAYMENT_DEFAULT_PROVIDER` without its
     complete group fails boot;
   - `PAYMENT_DEFAULT_PROVIDER` must be listed when `PAYMENT_ENABLED_PROVIDERS` is non-empty.
3. Update `.env.example` with commented safe placeholders only (no values), update
   `docs/environment-and-secrets.md`, and add safe boolean/list fields to `scripts/check-env.ts` (never print
   values).
4. Add env-schema unit cases in `tests/unit/env-schema.test.ts`: complete group accepted in dev, partial group
   rejected, sandbox group rejected in production, bad endpoint/return host rejected, enabled/default without
   group rejected, default not in enabled list rejected.

## 3. SDK/HTTP dependency isolation

- Prefer the official SDK only if it is maintained and fits server-side execution; otherwise use a minimal HTTP
  adapter. Record the choice and audit result in `docs/dependency-policy.md` (follow the §4c/D8 precedent).
  Check `pnpm audit --prod` before/after and document any justified overrides.
- Keep every SDK import inside `src/modules/money/providers/<provider>.provider.ts` (plus an ambient `.d.ts`
  if needed). Do **not** import the SDK from `payment.service.ts`, routes, schemas, models, registry consumers,
  web or admin.
- Create a fresh SDK/client per operation or otherwise guarantee no shared mutable auth state; use bounded
  timeouts; never log raw requests/responses/errors or credentials/tokens.
- The registry is the only core file that may import a concrete adapter module. The isolation regression test
  scans core files for SDK/adapter imports and provider names; keep it passing.

## 4. Implement the adapter

Create `src/modules/money/providers/<provider>.provider.ts` implementing `PaymentProvider` from
`src/modules/money/services/payment-provider.ts`:

- identity: `id`, `displayName`, `environment`, honest `capabilities`;
- `isConfigured()`: true only when complete validated config exists and passes the endpoint guard;
- `initiatePayment(input)`:
  - use the server order id/amount/customer data as provided (no client-controlled amount or currency);
  - parse the provider response strictly: trusted HTTPS checkout URL on provider domains, valid provider reference,
    matching merchant order id, amount (exact minor units; reject sub-poisha precision), currency;
  - return normalized `{ providerOrderId, checkoutUrl, metadata? }` or throw
    `PaymentProviderMalformedResponseError` / `PaymentProviderMismatchError` /
    `PaymentProviderUnavailableError` with a short bounded `reason`;
- `verifyPayment(input)`:
  - validate returned provider reference, merchant order id, amount, currency and status code before returning;
  - map provider statuses to `verified` / `failed` / `cancelled` / `pending`; never infer success from a generic
    HTTP 200 or a browser query string;
  - return normalized `{ status, providerOrderId, orderId, amountMinor, currency, providerCode,
providerTransactionId, paymentMethod, metadata? }`;
  - reject malformed/mismatched statuses with the normalized errors and bounded reasons;
- optional `cancelPayment`: implement and advertise `capabilities.cancellation` only if the provider actually
  supports cancellation; otherwise leave it undefined and the capability false;
- `capabilities.webhooks`: set true only when a signed webhook handler is actually implemented (see §7); default
  false.

Provider-specific metadata must be bounded primitive key/values; raw provider payloads must not be stored.

## 5. Register the adapter

In `src/modules/money/services/payment-provider-registry.ts`:

- import the new adapter and include it in `createDefaultPaymentProviderRegistry()`;
- do not change selection rules or add provider-specific branches to the registry or `PaymentService`;
- ensure `PAYMENT_ENABLED_PROVIDERS` / `PAYMENT_DEFAULT_PROVIDER` schema enums include the new id;
- verification resolves only via the intent's persisted provider/environment, never via client claim.

No change is required to `PaymentService`, customer routes, payment schemas or the intent model for a generic
adapter that fits `PaymentProvider`. If a provider needs new normalized fields, extend the provider-neutral
contract (and schemas/OpenAPI) rather than leaking raw provider fields into core state.

## 6. API, OpenAPI and frontend boundary

- Existing endpoints stay provider-neutral:
  - `GET /api/v1/auth/market/projects/{id}/payments`;
  - `POST /api/v1/auth/market/milestones/{id}/payments` with optional `{ provider }`;
  - `POST /api/v1/auth/market/payments/verify` with `{ providerOrderId, provider? }`;
  - `POST /api/v1/auth/market/payments/{provider}/verify` (compatibility form).
- Regenerate OpenAPI and clients after contract changes:
  - server: `pnpm openapi:generate`;
  - web/admin: `pnpm api:sync && pnpm api:generate` (and `pnpm api:check` where available).
- Web stays provider-neutral through `src/features/market/payments.ts` and `PaymentReturn.tsx`. Add only the
  provider's return query parser to `src/features/market/payment-returns.ts` and point the provider's return URL
  at `/payments/return/<provider>`. The parser may only extract a locator, never a success status.
- The return UI must continue to state that sandbox verification is test-only and that no real money was
  received. Do not render a sandbox verification as a funded milestone, paid invoice or paid entitlement.
- Admin receives no provider SDK or credentials; it only consumes generated API types/OpenAPI.

## 7. Callback/webhook rule

Do not invent webhook behaviour during onboarding:

- Redirect-only providers (including ShurjoPay) use the browser return boundary and server-side verification;
  keep `webhooks: false`.
- A provider that requires server-to-server events needs a separate, approved design and implementation:
  raw-body signature verification, timestamp/replay protection, event idempotency, secret namespace and
  rotation, audit/observability, and explicit event-to-intent matching. Until that exists, advertise
  `webhooks: false` and do not add a route that trusts unauthenticated callbacks.
- A browser return query/param is never proof of payment. All verification is server-side against the persisted
  intent and the provider.

## 8. Money boundary and live integration (separate phase)

- A sandbox adapter's verified result remains `sandbox: true` / `realMoneyReceived: false`; it must not create
  `money_funds`, ledger entries, invoices, milestone funding, paid entitlements, releases, payouts or
  withdrawals.
- Only after the `D-M14-01` condition is satisfied (named partner + signed partner contract + written legal
  clearance) and a dedicated implementation/approval may a live adapter be integrated with the real money service
  (`recordFunding`, ledger, invoices, fees, releases). That phase must also cover idempotent
  webhook/verification-to-funding mapping, reconciliation, refunds/disputes, KYC/AML and provider contract terms.
  Do not bundle live money movement into adapter onboarding. Until then the registry treats any live-environment
  adapter as unauthorised (`live_not_authorized`) — adding one changes nothing and fails closed.
- Subscription billing, payouts, withdrawals, escrow/split settlement and real fee values stay blocked/parked
  until separately decided.

## 9. Tests and verification checklist

Add/update, at minimum:

1. `tests/unit/<provider>-provider.test.ts` — config guard, request construction, response mapping for every
   normalized status, malformed/mismatch/unavailable/timeout errors, no credential/token/raw-payload leakage.
2. `tests/unit/env-schema.test.ts` — namespace group and production/endpoint/return/default guards (§2).
3. `tests/unit/payment-provider-registry.test.ts` — registration/selection/default/capability/isolation checks
   (extend the core-file scan to cover any new core files if added).
4. `tests/db/` payment flow test with a fake/injected provider or sandbox credentials — eligibility, duplicate
   initiation, verification idempotency, mismatch/IDOR/forged params, and the no-funds/no-ledger/no-invoice
   invariant for sandbox.
5. Web `tests/unit/` for the generic return parser/UI (supported/unsupported provider, locator-only, pending/
   failed/verified test-only wording).
6. Run gates: server `pnpm verify`, targeted DB tests, full `pnpm test:db`; web `pnpm verify` and E2E where
   applicable; admin `pnpm verify` + `pnpm api:check` + `pnpm api:mirror-check`.
7. Update docs/register statuses explicitly as **implemented / partial / blocked / parked**; never record a
   live capability as done while `X-FIN-01` or legal/finance approval is open.

## 10. Acceptance review

- [ ] Provider id only appears where configuration/vocabulary, adapter/docs/tests require it.
- [ ] No SDK import outside `providers/<provider>.provider.ts`; isolation test green.
- [ ] Namespaced env group validated at boot; sandbox group rejected in production; `.env.example` and env docs
      updated; no values committed/logged.
- [ ] Adapter returns only normalized statuses/errors; capabilities honest; bounded timeout; strict validation.
- [ ] Registry selects config-driven default deterministically and fails safe on ambiguity.
- [ ] Persisted intent provider/environment is authoritative for verification; cross-provider/environment
      verification impossible; duplicate terminal verification idempotent.
- [ ] Sandbox verification creates no real-money records; UI/test copy states test-only.
- [ ] No invented webhook; no second gateway added purely as a demonstration.
- [ ] OpenAPI/clients synced; all verification gates run and recorded.
