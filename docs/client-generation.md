# Typed API clients (M1-T09)

**Source of truth:** the OpenAPI document generated from the runtime Zod schemas (`pnpm openapi:generate`
writes `docs/openapi.json`). No hand-written schema duplicates it.

## Admin (done)

`scopewise-admin` generates `src/lib/api/generated/schema.d.ts` from the server document.

- `pnpm api:sync` copies the server document and regenerates the types.
- `pnpm api:check` fails when the generated file is stale (a reproducibility test also runs in the unit suite).
- `pnpm api:mirror-check` fails when the admin's copy of the document differs from the server's.
- Adapters read responses through `DataOf<path, method>` types and are covered by
  `src/features/live-adapters.contract.test.ts`.

## Web (done)

`scopewise-web` uses the same generation and drift-check model (R8-01):

- `src/lib/api/openapi.json` is the committed OpenAPI mirror of this document; `pnpm api:sync`,
  `api:generate`, `api:check` and `api:mirror-check` mirror the admin scripts.
- `src/lib/api/generated/schema.d.ts` is generated with `openapi-typescript`; `src/lib/api/generated/index.ts`
  exposes `DataOf`, `BodyOf`, `QueryOf` and `ApiErrorBody` over it.
- Feature wire types are aliases over those helpers: market/quote/delivery (`c9c50c38`, `src/features/market/types.ts`),
  plan (`src/features/plan/types.ts`), quotes (`src/features/quotes/types.ts`), marketplace profile
  (`6a73381`, `src/features/marketplace-profile/types.ts`) and customer account/auth/notifications/leads/legal
  (`6afb05b`). Pure UI projections stay explicit (`CurrentCustomer`, `ConsentWording`, editor `Pick` subsets).
- Compile-time drift guards live in `tests/unit/market-contract.test.ts`,
  `tests/unit/marketplace-profile-contract.test.ts` and `tests/unit/customer-account-contract.test.ts`.
- CI checks out this repository at the pinned ref and runs `pnpm api:mirror-check` + `pnpm api:check`.

## Rule for new endpoints

Add the route to the server's endpoint registry first, regenerate the OpenAPI document, then run `api:sync`
in the admin and the web. A pull request that changes a route without regenerating fails `api:check`.
