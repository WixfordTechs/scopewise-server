# Security, load and index review (R8-04, R8-05) — 2026-12-18

Scope: server hardening verification run during R8 against a local throwaway single-node replica set
(port 27119, deleted afterwards). No Atlas or production data was touched. This is **not** an external
penetration test; that remains an owner engagement (M16-T07).

## 1. Dependency scan (R8-04)

`pnpm audit --prod` on 2026-12-18:

| Repo               | Before                 | Action                                                      | After  |
| ------------------ | ---------------------- | ----------------------------------------------------------- | ------ |
| `scopewise-server` | 6 (4 high, 2 moderate) | overrides: `basic-ftp@<6.2.4 → 6.2.4`, `zod@<4.6.6 → 4.6.6` | 2 high |
| `scopewise-admin`  | 0                      | —                                                           | 0      |
| `scopewise-web`    | 0                      | —                                                           | 0      |

The remaining two high advisories are `extract-zip <= 2.0.1` (symlink path traversal, GHSA-jmr9-qjv8-65gv and
GHSA-7pqw-9j4j-h8q3). There is **no patched version** yet. It arrives only through
`puppeteer-core > @puppeteer/browsers > extract-zip`, the browser-download tooling. The server only launches
a Chromium path supplied by the deployment (`CHROMIUM_PATH`) for PDF rendering and never calls the browser
installer, so the vulnerable path is unreachable at runtime; it stays visible in the audit until upstream
releases a fix. Re-check before launch.

## 2. Authorization / IDOR / injection (R8-04)

| Check                                                                                              | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staff authorization matrix (every protected staff endpoint × role, session revocation, suspension) | `tests/db/staff-authorization-matrix.db.test.ts` — 994 tests in the full DB run                                                                                                                                                                                                                                                                                                                                                                                                        |
| Customer authorization matrix and profile IDOR                                                     | `tests/db/user-authorization-matrix.db.test.ts`, `tests/db/profile-idor.db.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                    |
| Privileged mutations audit/idempotency scopes (compile/runtime registry guards)                    | `tests/unit/staff-endpoint-audit.test.ts`, `tests/unit/staff-endpoint-idempotency.test.ts`, `tests/db/privileged-ops-assurance.db.test.ts`                                                                                                                                                                                                                                                                                                                                             |
| Public body injection (MongoDB operators, unknown keys, malformed JSON)                            | new `tests/integration/input-hardening.test.ts` — 8 tests: six operator bodies rejected with `400 VALIDATION_FAILED`, `$where` extra key rejected, malformed JSON returns 400 without a stack/SyntaxError leak                                                                                                                                                                                                                                                                         |
| Search regex escaping                                                                              | `tests/db/settings-notifications-search.db.test.ts` "escapes regexp metacharacters in the query"                                                                                                                                                                                                                                                                                                                                                                                       |
| CSRF / BFF boundary                                                                                | Customer non-GET proxy calls refuse a foreign `Origin` with 403 (`src/app/api/market/[...path]/route.test.ts`); every web Server Action goes through `blocked()` (origin + config); admin auth/two-factor actions check `isSameOrigin()`; Next Server Action Origin check covers the remaining admin actions; cookies are `HttpOnly`, `SameSite=Lax` (web) / `Strict` (admin), `Secure` on https. The server trusts client IP headers only after the BFF key matches (`bff.guard.ts`). |
| Rate limits                                                                                        | new `tests/integration/public-rate-limits.test.ts` — 9 public customer entry points each return the standard `429 RATE_LIMITED` envelope after their configured limit (`signup`, `leads/quick-estimate`, `leads/consultation-request`, `verify-email`, `verify-email/resend`, `login`, `google`, `password/forgot`, `password/reset`). Global limiter and MongoDB shared store have unit/DB coverage (`tests/unit/rate-limiter.test.ts`, `tests/db/*rate*`).                           |
| Upload abuse                                                                                       | extended `tests/db/files.db.test.ts`: executable bytes renamed `.txt` refused before storage, >10 MB refused (422) before storage; plus existing magic-byte sniff, extension/content mismatch, empty file, contact details in filename, non-party 404, uploader-only removal.                                                                                                                                                                                                          |
| Startup smoke                                                                                      | fixed a circular-init crash (`review-intake.service` ↔ `crm.service`) found by starting `server.ts` directly; the live server now boots and answers `/health/live`.                                                                                                                                                                                                                                                                                                                    |

## 3. Load test (R8-05)

Environment: local app server (`node --env-file .env --import tsx server.ts`, PORT 5013), local throwaway
MongoDB replica set (same machine), seeded demo content, `RATE_LIMIT_MAX` raised so the global limiter did
not cap the test; server and DB share the laptop, so these are **dev-machine reference numbers**, not a
production SLA.

| Path set                                                                                                                                      | Script                                                     | Requests | RPS | p50      | p95       | p99       | Errors      |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | -------- | --- | -------- | --------- | --------- | ----------- |
| `/health`, `/health/ready` (10 s, 10 workers)                                                                                                 | `scripts/load-test.mjs`                                    | 7210     | 721 | 12.4 ms  | 21.8 ms   | 38.7 ms   | 0           |
| 10 staff read lists (audit 200, overview 30d, reviews, moderation, CRM, disputes, revenue, customers, search, notifications; 10 s, 5 workers) | `scripts/load-test.mjs` with `LOAD_PATHS` + `LOAD_HEADERS` | 892      | 89  | 41.7 ms  | 153.7 ms  | 196.4 ms  | 0           |
| Public Quick Estimate write (`/auth/leads/quick-estimate`, 100 unique leads, 10 concurrent)                                                   | `scripts/load-test-write.mjs`                              | 100      | 42  | 110.4 ms | 1402.8 ms | 1615.4 ms | 0 (all 202) |

Reference budgets for local/staging comparison (proposed, not a production guarantee): health p95 < 100 ms;
authenticated list p95 < 300 ms; public write p95 < 1500 ms. Write-path latency grows with transaction and
audit work; re-measure on staging with a production-sized dataset before launch.

`scripts/load-test.mjs` now accepts `LOAD_PATHS` (comma-separated) and `LOAD_HEADERS` (JSON) so the same
read-only script exercises authenticated lists. `scripts/load-test-write.mjs` is the new write-path load:
run it only against a local/staging database with demo consent seeded; it creates CRM leads.

## 4. Index review (R8-05)

Reviewed list queries against model declarations. Findings and fixes:

- `users` list paging sorts `{createdAt, _id}` with optional `status` filter; there was no index for that
  sort. Added `{createdAt: 1, _id: 1}` and `{status: 1, createdAt: 1, _id: 1}` in
  `src/modules/user-auth/models/user.model.ts`.
- `audit_events` cursor list sorts `{createdAt: -1, _id: -1}`; the existing index had only
  `{createdAt: -1}`. Added `{createdAt: -1, _id: -1}` in `src/shared/audit/audit.model.ts`.
- Confirmed existing indexes for the other heavy lists: projects `{postedAt: -1, _id: -1}` and
  `{status, agencyId, postedAt, _id}`, reviews `{status, createdAt, _id}`, notifications
  `{recipientId/userId, createdAt, _id}`, files `{resourceType, resourceId, createdAt, _id}`, funds
  `{status, fundedAt}`, payouts `{status, requestedAt}`, refunds `{createdAt}`, ledger
  `{account, postedAt}`.
- Regression guard: `tests/db/indexes.db.test.ts` now asserts the new tie-breaker indexes exist after
  `applyIndexes()`.

Production index creation remains `pnpm indexes:sync` (create-only, never drops; startup refuses while a
declared index is missing when `INDEX_CHECK_ON_START` is on).

## 5. Still open

- External penetration test and deployed-BFF CSRF review (owner/external).
- Upload malware scanning (X-FILE-01) was decided on 2026-12-19 (self-hosted ClamAV) and is built; the deployment must run `clamd` + `freshclam` or uploads fail closed with 503.
- Production-scale load test on staging with real data volume.
