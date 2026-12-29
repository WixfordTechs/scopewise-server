# Production readiness PR1 — security, integrity and release checks

Date: 2026-12-19. This is an implementation record, not a claim that ScopeWise is production-ready.
External legal/provider/pen-test/ops items remain tracked in the workspace `PRODUCTION_READINESS_REGISTER.md`.

## Implemented in PR1

- **Production environment fail-closed guards** (`src/config/env/schema.ts`):
  - `WEB_APP_URL` and `ADMIN_APP_URL` must use `https://` in production.
  - `CORS_ORIGINS` entries must be explicit `http(s)` origins; `*` is rejected everywhere and plain
    `http://` origins are rejected in production.
  - Existing production guards remain: BFF secrets, 2FA encryption key, audit email hash key,
    `STAFF_2FA_REQUIRED` cannot be false, Turnstile secret, allowed staff email domains.
  - `INDEX_CHECK_ON_START` remains on by default in production; deploy procedure still runs
    `pnpm indexes:sync` before start.
- **HTTP hardening** (`src/app.ts`):
  - `helmet` adds `Referrer-Policy: no-referrer` alongside `nosniff`, frame denial, HSTS and the
    same-site resource policy.
  - Flat urlencoded parsing (`extended: false`, bounded `parameterLimit`) so bracket syntax cannot
    create nested operator objects; JSON remains the API contract.
  - CORS allow-list headers include `Idempotency-Key` and `X-File-Name`.
- **Subscription/entitlement integrity** (`src/modules/marketplace/subscription-gate.ts`,
  `GET /api/v1/auth/market/subscription`):
  - The server stays authoritative: the D4 launch gate is explicitly reported as `gate: "off"`,
    `billingConfigured: false`, `paidEntitlement: false`, `allowed: true`.
  - No paid plan is invented while the payment provider/billing lifecycle is pending (M14-T11).
    Quote/bid tools remain available under the approved D4 launch decision.
- **Estimate authority**: `POST /api/v1/auth/briefs/{briefId}/estimates` requires a strict empty body,
  so a client cannot submit hours or a total; the server computes from the locked Scope Pack, published
  library and published rate card.

## Verified by

- `tests/unit/env-schema.test.ts`, `tests/unit/subscription-gate.test.ts`,
  `tests/integration/app.test.ts`, `tests/integration/input-hardening.test.ts`.
- `tests/db/user-authorization-matrix.db.test.ts` (284 cases) and existing staff authorization matrix.
- Existing parity suites (`estimate-parity.test.ts` server/web) remain the calculation contract.

## Known residual risks / external blockers

- External penetration test and deployed-BFF CSRF review (M16-T07/R8-04).
- Payment provider/funds-holding licence and KYC/AML (M14-T01/R6-01): funding, payouts and billing
  remain intentionally disabled/pending; no fake success is returned.
- ClamAV (`clamd` + `freshclam`) must be provisioned and verified in staging; production uploads fail
  closed with 503 when unconfigured.
- Legal texts, lawyer privacy review, accountant invoice/fee values, processor/hosting regions,
  backup restore drill and owner production sign-off remain owner/external actions.
- Full `pnpm test:db` was not rerun in this PR round; targeted authorization, estimate and money DB
  suites were run after the changes.
