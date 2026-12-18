# Security and performance review (P9 H-04, H-05) — 2026-12-16

Scope: what was checked in code and tests in this repository. It is **not** an external penetration test (M16-T07), a load test (M16-T08) or a legal review.

## Checked, with evidence

| Area                                   | Finding                                                                                                                                                                                                                            | Evidence                                                                                          |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Staff endpoint permissions             | Every staff route is declared once in `staff-auth.endpoints.ts`; a non-GET without `idempotency` and `audit` fails a unit test; a 403 is declared only on permission-gated routes.                                                 | `tests/unit/staff-endpoint-idempotency.test.ts`, `tests/db/staff-authorization-matrix.db.test.ts` |
| Customer endpoint permissions and IDOR | Authorization matrix and profile IDOR suites exist and pass.                                                                                                                                                                       | `tests/db/user-authorization-matrix.db.test.ts`, `tests/db/profile-idor.db.test.ts`               |
| Money permissions                      | View is `revenue`; fee versions `fees`; every money action `payouts` (admin only); finance cannot move money.                                                                                                                      | `tests/db/money.db.test.ts`                                                                       |
| Rate limits                            | A global limiter covers every route; every unauthenticated customer entry point (signup, quick-estimate, verify, resend, login, google, forgot, reset) also has its own limiter. The public legal read falls under the global one. | `src/app.ts`, `user-auth.routes.ts`                                                               |
| Headers and CORS                       | `helmet` runs first; CORS is an explicit allow-list.                                                                                                                                                                               | `src/app.ts`                                                                                      |
| Proxy trust                            | `TRUST_PROXY` is set from the environment and production warns when `X-Forwarded-For` arrives with it at 0. Value must be set to the real proxy count at deploy.                                                                   | `proxy-hint.middleware.ts`, `docs/hosting-and-proxies.md`                                         |
| BFF leg                                | Staff routes require the BFF key header; customer routes require the user BFF key.                                                                                                                                                 | `requireBff`, `requireUserBff`                                                                    |
| Idempotency                            | Every staff command takes an `Idempotency-Key`; financial commands keep their replay record 72 h.                                                                                                                                  | `idempotent-command.ts`                                                                           |
| Money integrity                        | Ledger is append-only (model hooks), postings must balance, keys are unique, daily reconciliation checks the ledger identity.                                                                                                      | `tests/db/money.db.test.ts`                                                                       |
| Audit                                  | Allow-listed metadata keys per event; append-only model.                                                                                                                                                                           | `audit.events.ts`                                                                                 |
| Dependencies                           | `pnpm audit --prod` on server (one moderate `semver` ReDoS via firebase-admin > jsonwebtoken, fixed with an override to 7.8.6), admin and web: no known vulnerabilities after the override.                                        | `pnpm-workspace.yaml`                                                                             |

## Indexes (H-05)

Reviewed the P4–P8 queries against their indexes. Added: milestone `{state, submittedAt}` (daily auto-release scan), fund `{fundedAt}`, payout `{requestedAt}` and refund `{createdAt}` (the unfiltered newest-first lists). Everything else the new modules filter on already had an index.

## Not done here (open)

- External penetration test, upload-abuse testing and CSRF review against the deployed BFF (M16-T07, M16-T09).
- Load test and budgets (M16-T08). Lists are capped at 200 rows and are not cursor-paginated yet; that is acceptable at launch volume and should be revisited with real data.
- Session cookie policy is set in the admin and web apps (BFF), not here; it was not re-audited in this pass.
- Dependency scan covers production dependencies only.
