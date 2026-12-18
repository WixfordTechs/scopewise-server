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

## Web (not done)

`scopewise-web` types responses by hand (`src/features/market/types.ts` and per-feature types), so a server
change can drift without a failing test. Plan item R8-01: add the same three scripts, generate
`src/lib/api/generated/schema.d.ts`, and replace the hand-written response types screen by screen as each
workspace screen moves to the live API (phases R2 to R4).

## Rule for new endpoints

Add the route to the server's endpoint registry first, regenerate the OpenAPI document, then run `api:sync`
in the admin (and in the web once R8-01 lands). A pull request that changes a route without regenerating
fails `api:check`.
