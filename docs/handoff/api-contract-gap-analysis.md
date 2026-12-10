# API Contract Gap Analysis

Legend: see [README.md](./README.md). **Backend-owned OpenAPI remains the source of truth**; nothing here
creates or approves an endpoint.

## 1. What exists (VERIFIED / IMPLEMENTED CONVENTION)

### 1.1 Endpoints

| Method | Path                                       | Source                                    | Notes                                                                 |
| ------ | ------------------------------------------ | ----------------------------------------- | --------------------------------------------------------------------- |
| GET    | `/health`, `/health/live`, `/health/ready` | `src/modules/health/health.controller.ts` | `docs/openapi.json` documents `/health/live` and `/health/ready` only |
| —      | `/api/v1/*`                                | `src/routes/index.ts`                     | **Empty router.** No product endpoint exists.                         |
| GET    | `/metrics`, `/docs`                        | `src/app.ts`, `src/routes/docs.routes.ts` | Operational; conditional on configuration                             |

`docs/openapi.json` (generated from runtime Zod schemas) contains 2 paths and 3 schemas (`FieldError`, `ErrorEnvelope`, `HealthStatus`).

### 1.2 Cross-cutting conventions already in code

| Convention           | Where                                                           | Detail                                                                                                                                                                                                                                                                   |
| -------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Success envelope     | `src/shared/http/envelope.ts`                                   | `{ success: true, statusCode, message, data, meta?, requestId? }`                                                                                                                                                                                                        |
| Error envelope       | `src/shared/errors/app.error.ts`, `error.normalizer.ts`         | `{ success: false, error: { code, message, requestId?, errors?, details? } }` — clients branch on `code`                                                                                                                                                                 |
| Error codes          | `ErrorCode`                                                     | `VALIDATION_FAILED, BAD_REQUEST, INVALID_ID, UNAUTHORIZED, INVALID_CREDENTIALS, TOKEN_EXPIRED, FORBIDDEN, NOT_FOUND, ROUTE_NOT_FOUND, CONFLICT, DUPLICATE_KEY, UNPROCESSABLE_ENTITY, REQUEST_TIMEOUT, RATE_LIMITED, INTERNAL_ERROR, DATABASE_ERROR, SERVICE_UNAVAILABLE` |
| Pagination metadata  | `PaginationMeta`                                                | `page, limit, total, totalPages, hasNext, cursor` (both offset and cursor fields exist; no endpoint chooses yet)                                                                                                                                                         |
| Request id           | `request-context.middleware.ts`                                 | Accepted/issued, echoed in `X-Request-Id`                                                                                                                                                                                                                                |
| Validation           | Zod 4 at the boundary                                           | `ValidationError` → `VALIDATION_FAILED` with field errors                                                                                                                                                                                                                |
| Rate limiting        | `src/app.ts`                                                    | One global per-IP limit; no per-route/login limiter                                                                                                                                                                                                                      |
| CORS                 | `src/app.ts`, `CORS_ORIGINS`                                    | Allow-list, `credentials: true`                                                                                                                                                                                                                                          |
| Timeouts, body limit | `request-timeout.middleware.ts`, `BODY_LIMIT`                   | Present                                                                                                                                                                                                                                                                  |
| Transactions         | Production requires replica set/sharded cluster (startup check) | Available in documented topology                                                                                                                                                                                                                                         |

### 1.3 Services without HTTP surface

| Service                  | Files                                         | Gap                                                                                        |
| ------------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Media (Cloudinary)       | `src/modules/media/**`, `src/shared/media/**` | No upload/download route, no authorization, `ownerId` optional "once authentication lands" |
| Device tokens + FCM push | `src/modules/notifications/**`                | No registration route; no in-app notification store                                        |
| Mailer                   | `src/utils/mailer.ts`                         | Optional SMTP; no templates, no outbox                                                     |

## 2. Written proposals (PROPOSED — NOT APPROVED)

| Proposal                    | Files                                                                              | Scope                                                                                                                                                                                           |
| --------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staff authentication + RBAC | `docs/authentication-and-rbac-proposal.md`                                         | Opaque server session + HttpOnly cookie as design baseline (Option A), not selected                                                                                                             |
| Review Queue API            | `docs/backend-contract-review-queue.md`, `docs/openapi.review-queue.proposal.yaml` | `GET /api/v1/admin/reviews`, `…/summary`, `…/options`, `GET/PATCH …/{reviewId}`, `POST …/approve`, `POST …/return`                                                                              |
| Review Queue business rules | `docs/review-queue-business-decisions.md`                                          | RQ-01…18                                                                                                                                                                                        |
| Decision register           | `docs/phase-10-decision-register.md`                                               | 35 rows `OPEN`, 26 `PROPOSED`, **0 `APPROVED`** (re-counted 2026-12-10; earlier "36/27" included the vocabulary table — see [investigation-2026-12-10.md](./investigation-2026-12-10.md) §4 R1) |

## 3. Gaps by category

| Category                                                | Gap                                                                                                                                                                                                                                                                                                                                      | Evidence                                               |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| **Missing endpoints (everything product-facing)**       | Identity, projects, scope, estimates, bids, milestones, messaging, files, notifications, reviews, disputes, payments, admin operations — none exist. Only the Review Queue has a written (unapproved) contract.                                                                                                                          | `src/routes/index.ts`; §1.1                            |
| **Customer identity**                                   | No proposal covers client/agency accounts. The staff proposal explicitly excludes them ("must not be mixed into a staff permission model without a separate design").                                                                                                                                                                    | `authentication-and-rbac-proposal.md` §2               |
| **Inconsistent security declarations**                  | OpenAPI declares `bearerAuth`; the proposal's baseline is a cookie session. One must be chosen before any generated client is trusted.                                                                                                                                                                                                   | `openapi.document.ts`; proposal §3                     |
| **Error codes**                                         | Missing codes the proposals need: version/optimistic-lock conflict, idempotency-key reuse with different payload, CSRF failure, account suspended, step-up/MFA required, precondition failed (e.g. `M > 0` before approval), file-type/size rejected, quota exceeded. Currently collapsible only into `CONFLICT`/`UNPROCESSABLE_ENTITY`. | `ErrorCode` list §1.2; Review Queue contract §§ errors |
| **Pagination / filter / sort**                          | Meta supports page and cursor, but no list convention (query param names, max limit, default sort, filter grammar) is implemented. Review Queue proposes page/limit (default 25, max 100, `createdAt` asc — RQ-14 `PROPOSED`). Marketplace, inbox and activity lists need a cursor rule (stable ordering under inserts).                 | `PaginationMeta`; RQ-14                                |
| **Authorization rules**                                 | No guard/policy layer exists; resource-level rules (client owns project, agency bids, conversation membership) are undefined.                                                                                                                                                                                                            | register §9                                            |
| **State-transition contracts**                          | None defined for: scope confirmation, project publish, bid lifecycle, selection, milestone funding/release, change request, dispute, review moderation, agency verification. Review Queue transitions (`open → approved/returned`) are proposed only.                                                                                    | RQ-02 `OPEN`                                           |
| **Idempotency**                                         | Required by RQ-09 for approve/return; no general rule for payment/funding/introduction commands. `Idempotency-Key` header semantics not defined.                                                                                                                                                                                         | RQ-09 `OPEN`                                           |
| **File-upload contract**                                | No signed-upload or multipart route; no size/type policy; the frontend has **no size cap** and an extension allow-list `pdf, doc, docx, txt, png, jpg, jpeg, webp, gif` (`scopewise-web/src/features/workspace/lib/files.ts`).                                                                                                           | files doc                                              |
| **Notification delivery**                               | No in-app notification model, no preference model, no delivery/retry/outbox design (RQ-12: none in Phase 10).                                                                                                                                                                                                                            | `notifications` module                                 |
| **Data-shape inconsistencies (frontend vs. proposals)** | Admin UI types lack `version` (required by RQ-08); Review Queue list is proposed as a _summary_ while the admin drawer consumes a full record (needs a detail read); prototype statuses (`confirmed/assumed/review/excluded` scope items; client `changeRequest: none/pending/approved`) have no server enum.                            | `review-queue-api-integration.md` §1                   |
| **Dates, money, identifiers**                           | No convention for money representation (minor units + ISO currency?), decimal handling, time zones, ID format exposure (ObjectId vs. public id). **DECISION OPEN** — must be settled before the first money-bearing schema.                                                                                                              | —                                                      |

## 4. Required contract guidelines (PROPOSED — NOT APPROVED)

These are _constraints for the future contract-design phase_, not endpoint definitions.

1. Every mutating command accepts a client-generated idempotency key and returns the same result on replay.
2. Mutations on shared records carry a numeric `version`; stale writes return `409` with the current version.
3. Money is an integer minor-unit amount plus ISO-4217 currency; the client never sends a total, fee or tax.
4. List endpoints declare: default sort, max `limit`, filter fields, and whether paging is offset or cursor.
5. Every error is a documented `code`; new codes are added to `ErrorCode` and the generated OpenAPI together.
6. Authentication scheme in OpenAPI matches the approved session design (cookie vs. bearer), never both by accident.
7. Public object identifiers are opaque and not guessable; authorization is checked per resource, not just per route.

## 5. Contract work sequence (documentation only)

| Order | Contract                                                    | Blocked by                                                |
| ----- | ----------------------------------------------------------- | --------------------------------------------------------- |
| 1     | Error-code additions + list/idempotency/version conventions | none (can start)                                          |
| 2     | Customer + staff identity & session                         | AUTH/COOKIE/RBAC approvals                                |
| 3     | Brief / scope / estimate (read + review)                    | RQ-04/05/06, AI decisions                                 |
| 4     | Project, bid, shortlist, select                             | Marketplace/ranking policy; LEGAL on NDA/introduction fee |
| 5     | Conversations, notifications, files                         | Storage/retention decisions                               |
| 6     | Milestones, funding, release, refund, dispute               | LEGAL/COMMERCIAL + payment-provider decision              |
| 7     | Admin operational APIs                                      | Roles/permissions                                         |

No generated client should be produced before the corresponding OpenAPI paths are **approved and implemented**.

## 6. Build and OpenAPI baseline (verified 2026-12-10, HEAD `93f848c`)

Recorded by M0-T03 in the master plan (§6.4). Summary and **evidence-based gap list for M1** (nothing fixed here):

- `pnpm build` (tsc + tsc-alias) exit 0, 46 files to ignored `dist/`; `pnpm openapi:generate` exit 0, output byte-identical to the committed `docs/openapi.json` (OpenAPI 3.1.0, 2 paths, 3 schemas).
- Gaps: (1) `bearerAuth` declared but unused and no JWT exists — decide cookie vs bearer (M1-T07); (2) `FieldError`/`ErrorEnvelope` registered but never referenced, no error responses documented; (3) no `operationId`s; (4) `GET /health`, `/metrics`, `/docs*` are routes without spec entries and the `System` tag is empty; (5) no test compares registered routes with the spec; (6) `/api/v1` is an empty router — no product contract exists; (7) incremental `tsbuildinfo` can mask missing emit on a stale `dist/` — build from clean in CI/Docker; (8) title reads `scopewise-server-api API`.
