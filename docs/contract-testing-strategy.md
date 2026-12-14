# ScopeWise — Contract-Testing Strategy (M1-T08)

> **Task:** M1-T08 · **Status:** strategy only, produced 2026-12-13 · **No framework is implemented by this document.**
> **Decision basis:** N-DATA-01a (ids), N-DATA-01b (pagination, option B), N-DATA-01d (error codes), N-DATA-01e (OpenAPI security), X-FIN-04 (money, BDT-only launch), AUTH-15 (BFF-only ingress), AUTH-03 (opaque sessions), SA-16 (role → permission matrix), AUDIT-08 (audit read access) — all **APPROVED**; N-DATA-01c (idempotency) route scope is **DEFERRED** to M2-T05: no operation may be documented as idempotent yet. The two idempotency error codes are already registered (M2-T05 infrastructure).
> **Repository:** `scopewise-server` at `eabf0d2`. Every statement about the current implementation below was read from the code at that commit, not from an earlier report.

---

## 0. Scope

This document defines **how** future tests validate real HTTP requests and responses against the generated OpenAPI document: the source of truth, request validation, response validation, error/security/pagination coverage, the unit ↔ HTTP ↔ MongoDB split, CI placement, failure policy, and the link to typed-client generation (M1-T09).

**Not in scope (deliberately):**

- No validator package is installed, chosen as an authoritative decision, or wired into runtime middleware.
- No test is written and no `src/**`, `tests/**`, `docs/openapi.json`, manifest, lockfile or CI file is changed.
- No product endpoint, permission, error code, pagination convention or money rule is invented.
- The Review Queue proposal stays unimplemented; §14 of `docs/backend-contract-review-queue.md` records its amendments (M1-T11).

---

## 1. Verified current state

| Area                         | Fact (evidence at `eabf0d2`)                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract source              | `buildOpenApiDocument()` in `src/routes/docs.routes.ts` builds the document from the runtime Zod registry (`@asteasolutions/zod-to-openapi`); health paths, staff auth/management paths, customer auth paths and money components are registered into it                                                                                 |
| Generation                   | `pnpm openapi:generate` → `scripts/generate-openapi.ts` writes `docs/openapi.json` (pretty-printed, trailing newline). It sets `NODE_ENV=test` and a placeholder `MONGODB_URI` so env validation passes before importing the app graph                                                                                                   |
| Serving                      | `GET /docs/openapi.json` and Swagger UI at `/docs`, mounted only when `METRICS_ENABLED` (on outside production, off in production)                                                                                                                                                                                                       |
| Committed artefact           | `docs/openapi.json` is committed: **42 paths / 44 operations / 10 components** (including `ErrorEnvelope`, `ErrorCode`, `Money`, `Currency`, `PaginationMeta`, `OffsetPaginationQuery`, `CursorPaginationQuery`)                                                                                                                         |
| Drift detection              | CI step “OpenAPI spec is current”: `pnpm openapi:generate` then `git diff --exit-code docs/openapi.json`                                                                                                                                                                                                                                 |
| Runtime request validation   | **There is none.** No validation middleware exists (`src/middleware/` = error, http-logger, metrics, not-found, request-context, request-timeout). Controllers call Zod explicitly (e.g. `loginSchema.parse(req.body)`, `auditQuerySchema.parse(req.query)`); a `ZodError` is normalised to `400 VALIDATION_FAILED` by `ErrorNormalizer` |
| Runtime response validation  | None. Controllers serialise through `ApiResponse` / `ErrorMiddleware`; nothing checks a response against OpenAPI at runtime                                                                                                                                                                                                              |
| HTTP test harness            | Vitest + `supertest`; tests build the real app with `AppFactory.create({ rateLimit: false })` (`tests/integration/app.test.ts` and friends)                                                                                                                                                                                              |
| DB test harness              | `pnpm test:db` → `vitest.db.config.ts`; `tests/db/global-setup.ts` starts a throwaway single-node **replica set** via `mongodb-memory-server` on a random loopback port (refuses `27017`), `fileParallelism: false`, and each file calls `connectIsolatedDb(label)` for a unique database                                                |
| Existing contract assertions | `tests/integration/error-envelope.test.ts` (all 156 documented 4xx/5xx responses reference `ErrorEnvelope`; 409/412/400/500 over HTTP), `tests/integration/openapi-security.test.ts` (schemes, per-operation security, 403 placement, money components), `tests/integration/pagination-contract.test.ts` (meta shape, limits, 400s)      |
| Unit coverage gate           | `vitest.config.ts` already sets coverage thresholds (lines/functions/statements 60, branches 55). These are **existing** project rules for unit coverage, not contract coverage                                                                                                                                                          |

**Consequence for this strategy:** because the runtime does not validate requests or responses against the spec, contract tests must do that work in the test process. Any future runtime validation would be a separate, approved engineering change and is out of scope here.

---

## 2. A. Contract source of truth

1. **The generated document is the contract.** `docs/openapi.json` is produced from the same Zod schemas the handlers use, so a schema edit changes both the validation and the contract in one place.
2. **Tests obtain the contract from the generator, not from a file copy.** A test imports `buildOpenApiDocument()` (as `tests/integration/error-envelope.test.ts` and `openapi-security.test.ts` already do). Reading `docs/openapi.json` is allowed only for drift tests, because the file is the reviewed artefact; behaviour assertions must use the in-memory document so a stale file cannot hide a schema change.
3. **Drift is detected in CI, not by tests.** `pnpm openapi:generate` + `git diff --exit-code docs/openapi.json` fails the build when a schema change was not committed with its spec.
4. **No hand-written duplicate schema.** Tests must not restate the response shape as their own fixture-driven schema. They may assert targeted values (a specific `code`, a specific `meta.hasNext`), but shape validation must come from the contract. The existing frontend envelope mirrors (`scopewise-admin/src/lib/api/envelope.ts`) are the drift risk this rule avoids repeating inside the tests.
5. **One document per commit.** The document is a single shared registry (`OpenApiDocument.getShared()`); tests must not mutate it. A test that needs a modified contract should copy the JSON, not edit the registry.

---

## 3. B. Request validation

Two different things are often confused; this strategy keeps them apart.

| Direction                           | What it means                                                  | Where it belongs                                                                   |
| ----------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| **Client-side request conformance** | the request the test builds is valid according to the contract | future contract tests (assert before sending, or as part of the failure report)    |
| **Server-side request acceptance**  | the server accepts/rejects a request as documented             | existing Zod validation in controllers + HTTP tests asserting the documented error |

Rules for future tests:

1. **Method and path** come from the operation keys of the generated document. A test that calls a path absent from `paths` is a contract defect either in the test or in the spec — never a silent pass.
2. **Path parameters** must be exercised with the documented type and with one malformed value (e.g. `INVALID_ID`) to prove the documented `400` exists.
3. **Query parameters** must include: defaults omitted (to prove the default is applied), the documented maximum (to prove the cap), one over-limit value and one unknown parameter (to prove strict rejection for endpoints built with the M1-T05 builders).
4. **Required headers** are the BFF key and, when protected, the session token. Tests must send the wrong/missing key and assert the documented `401`/`503`, and send a session token where the operation documents none and assert it neither grants nor breaks anything.
5. **Request bodies** are validated against the operation’s `requestBody` schema in the document, and the handler’s own Zod schema is not re-tested for shape here (unit tests cover it).
6. **Content types:** only `application/json` is documented today; a form-encoded body must be rejected as a client error, and that expectation must be added only when the contract documents it.
7. **Authentication requirements** are request-side too: a test must not send a session token to an operation whose `security` lists only the BFF key and then claim the operation is authenticated.
8. **Invalid-request behaviour** is asserted against the documented status and `ErrorCode`, never against a message string.
9. **No claim of automatic runtime validation.** Tests must not describe the server as “OpenAPI-validated”. Only Zod-at-the-controller is real today, and the strategy keeps it that way unless a future decision changes it.

---

## 4. C. Response validation

Every contract test validates an **actual response produced by the running application** — `supertest` against `AppFactory.create(...)`, or the live app on a real database for DB-backed suites. Static fixture objects are never accepted as evidence of the contract.

Validation order (cheap → expensive; the first failure is the report):

| Step | Check                                            | Notes                                                                                                                                        |
| ---- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Status code is documented for that operation     | an undocumented status is a failure unless allow-listed (§10)                                                                                |
| 2    | `content-type` matches the documented media type | JSON only today                                                                                                                              |
| 3    | Documented response headers, where contractual   | currently none are contractual in the spec; `set-cookie` must never appear from the API (AUTH-15)                                            |
| 4    | Body validates against the documented schema     | success envelope, `ErrorEnvelope`, `PaginationMeta`, `Money` …                                                                               |
| 5    | Envelope invariants                              | success: `success === true`, `statusCode === HTTP status`; error: `success === false`, `error.code ∈ ErrorCode`, no `stack`/`data` confusion |
| 6    | Targeted semantics                               | e.g. `meta` present on a list and absent otherwise; `cursor === null` on the last page                                                       |

Per response family:

- **Success envelopes** — validate `data` against the operation’s `200`/`201`/`202` schema; assert `statusCode` equals the HTTP status.
- **Error envelopes** — validate against `#/components/schemas/ErrorEnvelope` and assert the specific `error.code`.
- **Pagination metadata** — offset pages must carry `page/limit/total/totalPages/hasNext` and no `cursor`; cursor pages must carry `limit/hasNext/cursor` and no totals.
- **Authentication failure** — missing/invalid BFF key or session ⇒ documented `401`, `UNAUTHORIZED`/`INVALID_CREDENTIALS` as applicable.
- **Authorization failure** — a signed-in role without the permission ⇒ documented `403 FORBIDDEN`; the operation must document `403` if and only if it enforces a permission (already asserted by `openapi-security.test.ts`).
- **Validation failure** — `400 VALIDATION_FAILED` with `errors[]` field paths.
- **Not found** — `404` with `NOT_FOUND`/`ROUTE_NOT_FOUND`.
- **Conflict / precondition** — `409 VERSION_CONFLICT` for a stale `version` (when RQ-08 is approved), `412 PRECONDITION_FAILED` for a failed business precondition, `409 DUPLICATE_KEY` for a unique-constraint clash. These exist as codes today; no endpoint uses them yet.

---

## 5. D. Error-contract coverage

Built on the approved registry (`src/shared/errors/error.codes.ts`), never on a second list.

| Assertion                            | How it is satisfied                                                                                                                                                                                     | Status                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Every code has one documented status | `ErrorCode` component description is generated from `error_status`; a test asserts each `` `CODE` → status `` line exists                                                                               | already implemented (`error-envelope.test.ts`) |
| `ErrorEnvelope` schema compliance    | all 4xx/5xx responses reference the component; a test walks every operation and asserts the `$ref`                                                                                                      | already implemented                            |
| Shipped codes never change status    | `error-registry.test.ts` pins the 20 pre-registry pairs and documents the two deliberate call-site overrides (`REQUEST_TIMEOUT`→503 at the timeout middleware, `INVALID_TOKEN`→401 on the Google paths) | already implemented                            |
| New codes are additive only          | adding a code without a status does not compile (`Record<ErrorCode, number>`); tests assert the enum equals the registry                                                                                | already implemented                            |
| Documented statuses are real         | a test must trigger each documented non-2xx status at least once per route family                                                                                                                       | **future** (per-operation matrix)              |
| No undocumented status               | any observed status absent from the operation’s `responses` fails, except the allow-list in §10                                                                                                         | **future**                                     |
| No incorrectly documented status     | a documented status that is never reachable for that operation must be removed from the spec                                                                                                            | **future**                                     |
| Idempotency codes registered, unused | `IDEMPOTENCY_KEY_REUSED`/`_REQUIRED` are in the registry; no operation may cite them (N-DATA-01c)                                                                                                       | registry asserted; no-use **future**           |

Rule: a test failure here is reported as **contract drift**, not as a test bug, unless the code change that caused it is itself unapproved.

---

## 6. E. Security-contract coverage

Bound by N-DATA-01e (schemes), AUTH-15 (BFF-only) and AUTH-03 (opaque sessions).

| Assertion              | Notes                                                                                                                                                                                                                                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exactly four schemes   | `staffBffKey`, `staffSession`, `userBffKey`, `userSession`; no `bearerAuth`, no cookie scheme, no `bearerFormat: JWT`                                                                                                                                                                                           |
| No global `security`   | every protected operation declares its own requirement object (AND semantics inside one object)                                                                                                                                                                                                                 |
| Per-operation accuracy | the scheme list is derived from `staff_endpoints` / `user_endpoints`, the same registries the routers mount — the DB authorization-matrix tests keep those equal to the mounted routes                                                                                                                          |
| Anonymous operations   | `GET /health/live`, `GET /health/ready` carry no `security`; public auth operations carry only their BFF key                                                                                                                                                                                                    |
| BFF key requirement    | every `/api/v1/**` operation lists its own BFF key; a request without it must fail with the documented `401` (and `503` when the secret is unconfigured)                                                                                                                                                        |
| Session requirement    | present exactly on protected operations; a missing/expired/suspended session must fail `401`                                                                                                                                                                                                                    |
| Permission operations  | staff operations document `403` only where `requirePermission(...)` runs, and name the permission plus the roles holding it from SA-16. Customer operations may document `403` for a business rule instead (today `EMAIL_NOT_VERIFIED` on sign-in), so a test must assert the `error.code`, not just the status |
| No runtime change      | these tests observe authorization; they never alter middleware, permissions or roles                                                                                                                                                                                                                            |

---

## 7. F. Pagination-contract coverage

Bound by N-DATA-01b (option B) and the M1-T05 helpers (`src/shared/http/pagination.ts`).

- **Offset** — default `page=1, limit=20`; `limit` capped at 100; `page 0`, fractional and over-limit values rejected as `400 VALIDATION_FAILED`; meta carries `total`/`totalPages`/`hasNext`; a page past the end reports `hasNext:false` instead of erroring.
- **Cursor** — opaque cursor from `meta.cursor`; last page returns `cursor: null`; a tampered/truncated cursor is `400` (currently `BAD_REQUEST`, the shipped behaviour of the audit list — changing that code is a decision, not a test choice); deterministic ordering with the `_id` tie-breaker, proven by walking a seeded collection and asserting no row is seen twice or missed.
- **Limits** — the shared default is 20 / max 100. An endpoint with a different documented maximum (the audit list uses 200) must state it in the spec and its test; that is an override, not a new convention.
- **Consistency with the spec** — the operation must document the same parameters and `meta` shape the handler accepts and returns. Where an endpoint extends the base schema with filters, unknown parameters are rejected (`VALIDATION_FAILED`).
- **No alternative conventions** — no `offset`/`skip` query names, no page-size header, no cursor format other than the shared codec.

---

## 8. G. Database-backed contract tests

| Test kind                    | Runs in             | Use for                                                                                                                                                                                                                   |
| ---------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Unit**                     | `pnpm test` (no DB) | pure functions and schemas: money parsing/formatting, pagination codec, error registry, Zod error mapping, permission matrix, description generation                                                                      |
| **HTTP integration**         | `pnpm test` (no DB) | envelope shape, routing, 404, documented statuses that do not need persistence, security-scheme placement, spec self-consistency, pagination on in-test routers                                                           |
| **Real MongoDB integration** | `pnpm test:db`      | anything whose contract depends on stored state: session lifecycle (idle/absolute/rotation), audit ordering and cursor paging, unique-constraint conflicts (`DUPLICATE_KEY`), transactions, index gaps, money persistence |

Rules:

1. A contract test uses MongoDB **only when the behaviour under test cannot be produced without it**. The default is an HTTP test against a database-free app.
2. Existing DB tests must never be replaced by mocks; they are the evidence for transaction, audit and session behaviour.
3. A DB-backed contract test still validates the **response** against the generated contract — the database is the fixture, not the assertion.
4. Tests that need a database must fail loudly when `inject("mongoUri")` is missing (the DB config provides it); they must never fall back to a developer database.

---

## 9. H. CI and reproducibility

The sequence below extends the existing `verify` job; it does not replace it. CI itself is unchanged by this task.

| Order | Step                    | Command                                                            | Why here                                           |
| ----- | ----------------------- | ------------------------------------------------------------------ | -------------------------------------------------- |
| 1     | Type packages present   | `pnpm check:types`                                                 | a missing `@types/*` silently widens types         |
| 2     | Typecheck (src + tests) | `pnpm typecheck` / `pnpm typecheck:test`                           | contract tests are TypeScript too                  |
| 3     | Lint + format           | `pnpm lint`, `pnpm format:check`                                   | the strategy document and future tests are covered |
| 4     | Unit + HTTP integration | `pnpm test`                                                        | fast; includes spec self-consistency today         |
| 5     | DB integration          | `pnpm test:db`                                                     | slow, replica set, no parallelism                  |
| 6     | Build                   | `pnpm build`                                                       | compile output must exist                          |
| 7     | Spec freshness          | `pnpm openapi:generate` + `git diff --exit-code docs/openapi.json` | fails on uncommitted contract change               |
| 8     | (future) Contract suite | `pnpm test:contract` or an added flag                              | fails with operation-level detail                  |

**Failure reporting (required format for the future suite):** each failure names the operation (`POST /api/v1/staff/auth/login`), the direction (request/response), the JSON pointer of the failing schema node, the expected vs actual value, and the `requestId` from the response. A contract failure must be distinguishable from a business-logic failure in the log line.

**Reproducibility:** the spec is generated with fixed env defaults in the script, so the document does not depend on a developer machine. DB tests bind to a random loopback port and refuse `27017`, so they cannot touch real data.

---

## 10. I. Coverage and failure policy

**Minimum categories** (not a percentage):

1. Every documented operation has at least one success-path test and one authentication-failure test.
2. Every documented 4xx/5xx status is produced at least once somewhere in the suite.
3. Every error code reachable today has a test that produces it.
4. Every operation with `security` naming a session has a test that omits it.
5. Every operation documenting `403` has a test with a role that lacks the permission.
6. Every list operation has offset-or-cursor tests matching its documented parameters and `meta`.
7. Every money field returned by an endpoint is exercised in BDT and rejected in another currency.

No arbitrary percentage target is introduced: the project already has unit-coverage thresholds in `vitest.config.ts`, and contract coverage is judged by the categories above.

**Detection rules**

| Situation                            | Detection                                                                   | Handling                                           |
| ------------------------------------ | --------------------------------------------------------------------------- | -------------------------------------------------- |
| Missing response schema              | an operation has no schema for a documented status, or `responses` is empty | failure; the operation must document its statuses  |
| Undocumented status returned         | observed status ∉ `responses`                                               | failure unless it is on the intentional allow-list |
| Schema incompatibility               | validator reports a pointer                                                 | failure with pointer + expected/actual             |
| Intentionally undocumented behaviour | must be listed with a reason                                                | allow-list below, reviewed like code               |

**Intentional allow-list (verified today):**

| Endpoint                              | Why undocumented                                                      |
| ------------------------------------- | --------------------------------------------------------------------- |
| `GET /health`                         | readiness alias for simple probes; documented form is `/health/ready` |
| `GET /metrics`                        | Prometheus text format, not JSON; enabled only when `METRICS_ENABLED` |
| `GET /docs`, `GET /docs/openapi.json` | developer tooling, enabled only when `METRICS_ENABLED`                |

Everything else is either documented or a defect. Adding to this list requires a reviewed reason in the containing PR — never a silent skip.

**Contract-change review:** a diff to `docs/openapi.json` must be accompanied by the schema change that produced it (CI enforces freshness), and a removal or rename of a field, code, parameter or status is a **breaking** change requiring the compatibility note in the PR body. Additions are non-breaking.

---

## 11. J. Relationship with M1-T09 (typed client generation)

- The contract tests are the guard rail for generated clients: a generator can only produce a client as correct as the document, so every operation a client calls must have a response schema the suite validates.
- **The suite validates responses; a generator validates nothing.** Generated types prove compilation, not runtime shape — both are needed.
- **Sequencing:** the contract suite should exist and be green before clients are generated, so a generator bug is distinguishable from a contract bug.
- **Feedback loop:** when a client fails on a response the suite accepted, the suite has a gap — add the case before patching the client.
- **No generator decision here.** Library, licence, location of generated code and the CI drift check belong to M1-T09 and dependency policy D8; this document names none of them as approved.

---

## 12. Dependency options (no approval requested or implied)

Today the project has no JSON-Schema validator: `zod` + `@asteasolutions/zod-to-openapi` produce the document, and nothing consumes it for validation. Adding a validator is a **test-time** dependency, and under D8 it needs, in the PR body: need, alternatives, licence, maintenance, install scripts, transitive size and `pnpm audit` before/after.

| Approach                                                               | Shape                                                                                                    | Trade-off                                                                                                                    |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| A. JSON-Schema 2020-12 validator at test time (OpenAPI 3.1 is 2020-12) | test helper compiles each operation’s schemas from `buildOpenApiDocument()` and validates real responses | no runtime change; one dev dependency; must handle `$ref` resolution and `nullable`/`type` union differences correctly       |
| B. Purpose-built OpenAPI request/response validator                    | wraps the document, per-operation validation                                                             | smaller glue code, but another package with its own OpenAPI-version support matrix to audit                                  |
| C. Runtime middleware validator                                        | validates traffic in production                                                                          | **rejected for now**: it changes runtime behaviour, costs per request, and needs its own decision; nothing in M1 asks for it |
| D. Hand-written assertions only                                        | no dependency                                                                                            | no drift protection; rejected as the primary mechanism (allowed for targeted semantic assertions, §4 step 6)                 |

**Recommendation (not an approval):** approach A or B, decided with a short spike that proves three cases against the real document — a valid `200`, an `ErrorEnvelope`, and a paginated `meta` — before any package is added. The spike is where the D8 evidence is produced.

---

## 13. What a future implementation would add (not now)

1. `tests/contract/` helpers: load `buildOpenApiDocument()`, resolve `$ref`s, compile per-operation validators once per test process.
2. A `validateResponse(operationId | method+path, response)` helper plus a `validateRequest` helper for client-side conformance.
3. A generated operation matrix test: every documented operation × {success, missing BFF key, missing session, permission-less role} — skipping cases that the security object forbids.
4. A single opt-in command (`pnpm test:contract`) so the suite can be adopted without changing the default test run, then wired into CI in step 8 of §9.
5. The allow-list from §10 encoded as data, so a new undocumented endpoint fails by default.

---

## 14. Verification of this document

| Check                               | Command                                                               | Expected                                                  |
| ----------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------- |
| Only the strategy document is added | `git status --porcelain`                                              | one untracked `docs/contract-testing-strategy.md`         |
| No generated-artefact drift         | `pnpm openapi:generate` then `git diff --exit-code docs/openapi.json` | exit 0                                                    |
| Full verification unchanged         | `pnpm verify`                                                         | exit 0 (unit + HTTP integration, typecheck, lint, format) |
| No runtime/CI/package change        | `git diff --stat`                                                     | empty                                                     |
| Referenced decisions                | read from `PRODUCT_DECISIONS.md`                                      | statuses as stated in the header                          |
| Claim audit                         | §1 table                                                              | every row traceable to a file at `eabf0d2`                |

`pnpm test:db` is not required: this task changes no runtime, test or schema file, so the database suite cannot be affected.
