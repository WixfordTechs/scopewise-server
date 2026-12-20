# Payment coupling audit and isolation list

Scope: the provider-agnostic payment boundary added on top of the existing ShurjoPay sandbox integration.
Related docs: [`payment-architecture.md`](./payment-architecture.md),
[`payment-provider-onboarding.md`](./payment-provider-onboarding.md),
[`environment-and-secrets.md`](./environment-and-secrets.md).

## 1. Coupling matrix

| File / area                                                                 | Role                                                                                         | Provider-specific coupling                                                                                                                                                              | Isolation rule                                                                                                              |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `src/modules/money/payment.constants.ts`                                    | Provider id vocabulary, environment enum, safe id pattern                                    | Lists `shurjopay` in `payment_provider_ids` (configuration vocabulary only)                                                                                                             | No SDK, no branching; adding a provider adds an id here + env schema                                                        |
| `src/modules/money/services/payment-provider.ts`                            | Provider contract, normalized results/capabilities/errors                                    | None (no provider names/imports)                                                                                                                                                        | Pure types + error classes; never import an adapter or SDK                                                                  |
| `src/modules/money/services/payment-provider-registry.ts`                   | Adapter registration, enabled/default selection, summaries, intent resolution                | Imports `shurjopaySandboxProvider` (the **only** core file allowed to import a concrete adapter)                                                                                        | Keep selection generic; test overrides via `setPaymentProviderForTests`; no provider-specific `if` branches                 |
| `src/modules/money/services/payment.service.ts`                             | Orchestration, eligibility, transaction boundaries, verification, audit, metadata sanitizing | **None** — no provider id, adapter path or SDK import; resolves via registry and persisted intent                                                                                       | Must stay provider-neutral; external calls outside DB transactions; sandbox never writes funds/ledger/invoices/funding      |
| `src/modules/money/payment.schemas.ts`                                      | API request/response Zod contracts                                                           | None (provider id accepted by pattern, not literal)                                                                                                                                     | Generic `provider` string; sandbox/realMoneyReceived flags are explicit                                                     |
| `src/modules/money/models/payment-intent.model.ts`                          | Payment intent persistence                                                                   | None required: `provider` is a free string with length cap; environment enum shared; legacy `bankTransactionId` field comment mentions the first adapter only for compatibility         | New adapters need no model migration; keep provider-neutral fields and unique constraints                                   |
| `src/modules/marketplace/routes/market.customer.routes.ts`                  | Customer HTTP routes for list/initiate/verify                                                | None (route comments mention sandbox testing)                                                                                                                                           | No SDK/adapter import; endpoints remain provider-neutral; auth/ownership/validation enforced here and in service            |
| `src/modules/marketplace/market.endpoints.ts`                               | Endpoint contracts/OpenAPI metadata                                                          | None (text describes payment provider summaries generically; verify routes generic)                                                                                                     | Keep response/request schemas provider-neutral; regenerate OpenAPI on change                                                |
| `src/config/env/schema.ts`                                                  | Startup validation and provider credential namespaces                                        | Contains the `SP_*` ShurjoPay sandbox namespace, endpoint/return guards, production rejection, and provider-neutral `PAYMENT_ENABLED_PROVIDERS` / `PAYMENT_DEFAULT_PROVIDER` validation | Every provider owns its own prefix/group; all-or-nothing + production rules; never leak values                              |
| `.env.example`                                                              | Safe placeholders for local env                                                              | Documents `SP_*` placeholders and `PAYMENT_*` selection                                                                                                                                 | Names/placeholders only; never real credentials                                                                             |
| `scripts/check-env.ts`                                                      | Safe deploy preflight summary                                                                | Reports `shurjopaySandboxConfigured` boolean + payment enabled/default lists                                                                                                            | Never print values/secrets                                                                                                  |
| `src/modules/money/providers/shurjopay.provider.ts` + `shurjopay-sdk.d.ts`  | ShurjoPay adapter and ambient SDK types                                                      | **All** ShurjoPay SDK/response/status/amount mapping lives here                                                                                                                         | Only provider file that imports the `shurjopay` SDK; bounded timeouts, strict validation, normalized errors, no raw logging |
| `src/modules/money/services/payment.service.ts` / routes / models / schemas | Core                                                                                         | No `shurjopay` string/import in behavior (routes comment is documentation only)                                                                                                         | Enforced by source-scanning regression test in `tests/unit/payment-provider-registry.test.ts`                               |
| `scopewise-web/src/features/market/payments.ts`                             | Customer API helpers and sandbox wording                                                     | Generic: provider id/name are data from server summaries; status copy says sandbox/test-only                                                                                            | No provider SDK/credentials; never infer success client-side                                                                |
| `scopewise-web/src/features/market/PaymentReturn.tsx`                       | Generic return/status UI                                                                     | None (renders provider id/environment from API response)                                                                                                                                | Calls generic verify API; no provider-specific branches                                                                     |
| `scopewise-web/src/features/market/payment-returns.ts`                      | Provider-specific return-query parsing                                                       | `shurjopay` parser extracts `order_id` locator only                                                                                                                                     | Add a parser per provider; parser must never interpret a success claim                                                      |
| `scopewise-web/src/app/payments/return/[provider]/page.tsx`                 | Generic return route                                                                         | None (delegates parsing)                                                                                                                                                                | Primary return boundary                                                                                                     |
| `scopewise-web/src/app/payments/shurjopay/return/page.tsx`                  | Compatibility alias                                                                          | ShurjoPay route only                                                                                                                                                                    | Keep alias; new URLs use generic route                                                                                      |
| `scopewise-web/src/features/market/MarketJourney.tsx`                       | Milestone sandbox panel                                                                      | Provider choice rendered from server summaries; display name via server data                                                                                                            | Provider-neutral UI; explicit sandbox-only/no-real-money messaging                                                          |
| `scopewise-admin`                                                           | OpenAPI mirror + generated types                                                             | No provider SDK/credentials; no payment UI changes required for adapter addition                                                                                                        | Keep API mirror in sync; admin Payments stays read-only/refuses unsupported actions                                         |
| `package.json` / `pnpm-workspace.yaml` (server)                             | Dependency policy                                                                            | `shurjopay@0.12.1` dependency and related overrides exist only for the adapter                                                                                                          | SDK only imported by adapter; audit before/after; record new SDKs in `docs/dependency-policy.md`                            |
| `docs/shurjopay-sandbox.md`                                                 | Provider-specific sandbox evidence/docs                                                      | Provider-specific by design                                                                                                                                                             | Historical/sandbox detail; generic rules live in the architecture/onboarding docs                                           |

## 2. Allowed vs forbidden coupling

Allowed:

- Provider id names in configuration constants, env schema provider namespace, adapter itself, provider-specific
  docs, and tests/fixtures.
- The registry importing each concrete adapter for default registration.
- The web return parser map naming each provider.

Forbidden in provider-neutral core (`payment.service.ts`, `payment-provider.ts`, `payment.schemas.ts`,
customer routes/endpoints, payment intent model) and in web/admin:

- Importing the `shurjopay` SDK or an adapter module (except registry importing the adapter module);
- Branching on a provider id/status/code (`if (provider === "shurjopay")`, `sp_code`, etc.);
- Storing raw provider payloads/tokens/credentials or logging them;
- Treating a sandbox verification as funds/ledger/invoice/milestone funding;
- Adding a fake second provider/gateway in production code for demonstration (tests use fakes via the test-only
  registry override).

## 3. Dependency-isolation regression tests

`tests/unit/payment-provider-registry.test.ts` enforces, by reading source files:

- core files (`payment-provider.ts`, `payment.service.ts`, `payment.schemas.ts`, `payment.constants.ts`,
  `market.customer.routes.ts`, `market.endpoints.ts`) contain no `shurjopay` SDK import and no
  `providers/shurjopay` import;
- the ShurjoPay adapter is the file that imports the `shurjopay` SDK;
- additional assertions guard that provider-neutral core service/routes do not branch on the provider id and that
  the registry is the only core importer of the adapter (see the test file);
- fake-provider registry tests cover independent registration, duplicate rejection, enabled/config selection,
  deterministic single default, ambiguity failure, unknown/disabled/unconfigured rejection, summary capabilities
  and stored-provider/environment intent resolution.

`tests/unit/shurjopay-provider.test.ts` covers provider normalization and no-leak behavior;
`tests/unit/env-schema.test.ts` covers the `SP_*` namespace, production rejection, endpoint/return guards and
`PAYMENT_*` consistency; `tests/db/shurjopay-payment.db.test.ts` covers the database flow and sandbox
no-funds/no-ledger/no-invoice invariants; web `tests/unit/shurjopay-payment.test.tsx` covers the return boundary
and test-only wording.

## 4. Coupling findings / accepted decisions

- **Accepted:** the default registry imports the ShurjoPay adapter directly (static registration). This is the
  single intentional core→adapter edge; onboarding a provider adds one line there. The service never sees it.
- **Accepted:** `payment_provider_ids` is a closed compile-time tuple validated by env schema. Adding a provider
  requires a code change (constant + env schema + adapter + registry); this is intentional startup validation,
  not runtime plugin loading, so an unknown value cannot silently activate.
- **Accepted:** BDT-only currency typing (`"BDT"`) follows owner decision `X-FIN-04`; provider capabilities expose
  supported currencies for the UI/summaries. Widening currency is an owner decision.
- **Accepted:** `shurjopay` namespace is rejected in production. Live provider onboarding is blocked on
  `X-FIN-01` and must not reuse this sandbox namespace or endpoint.
- **Accepted:** browser-return only; ShurjoPay advertises `webhooks: false`. No webhook endpoint exists to avoid
  inventing unsigned callback behavior.
- **Known legacy:** `bankTransactionId` on the intent model is kept readable for records created by the first
  ShurjoPay sandbox release; new writes use `providerTransactionId` and the view falls back to the legacy field.
