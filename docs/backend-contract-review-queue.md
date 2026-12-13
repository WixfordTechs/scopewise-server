# Review Queue API — Contract Proposal

> **Status: proposed contract. Not implemented.**
>
> No route, controller, service, repository, Mongoose model, permission or database collection in
> this document exists in `scopewise-server` today. All paths, fields, permissions, statuses and
> examples are proposals for review. Do not generate clients or implement handlers from this file
> until the decisions in [review-queue-business-decisions.md](./review-queue-business-decisions.md)
> and [authentication-and-rbac-proposal.md](./authentication-and-rbac-proposal.md) are approved.

- Repository: `scopewise-server`
- Inspected branch/commit: `mahin` / `a9eb64f`
- Proposed OpenAPI: [`docs/openapi.review-queue.proposal.yaml`](./openapi.review-queue.proposal.yaml)
- Admin port: `scopewise-admin/src/features/review-queue/repository.ts`
- Admin integration blueprint: `scopewise-admin/docs/review-queue-api-integration.md`

---

## 1. Current backend facts

Confirmed by inspection:

- `/api/v1` is an empty router; only `/health` exists.
- There is no authentication, staff model, RBAC, review model or audit store.
- Success envelope: `{ success: true, statusCode, message, data, meta?, requestId? }`.
- Error envelope: `{ success: false, error: { code, message, requestId?, errors?, details? } }`.
- Stable existing error codes are defined in `src/shared/errors/app.error.ts`.
- Pagination metadata supports `page`, `limit`, `total`, `totalPages`, `hasNext`, `cursor`.
- Zod is the validation layer; OpenAPI is generated from Zod in the existing implementation.
- Request ids are accepted/issued by request-context middleware and echoed in `X-Request-Id`.
- Global rate limiting exists. Auth-specific limits do not.

No second envelope or API version is introduced. Review Queue uses `/api/v1`.

---

## 2. Frontend data requirements (derived from the actual UI)

The Admin Review Queue needs:

| UI need              | Data                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| Queue row            | review id, type, project, client, company, confidence, status, owner, created time, optional SLA due time |
| Filter tabs/counts   | counts for all open, assigned to me, medium, custom, scope                                                |
| Search               | request id, project, client, company                                                                      |
| Recently closed      | closed reviews with outcome, closer, closed time                                                          |
| Drawer detail        | brief, language, scope items + hours/status/notes, questions, note, owner, estimate, version              |
| Scope editor options | active analysts and Feature Library keys/names/categories                                                 |
| Actions              | save draft; request clarification/return; approve                                                         |

The mock also exposes a development-only “Simulate new request”. That is not an API capability.

The existing frontend does not need: financial ledger data, payment status, client contact details,
attachments, message threads, notifications, approval thresholds, or an audit timeline. Those must
not be added casually to this contract.

---

## 3. Resource and identifier proposal

Base resource: **review request** (a staff review of a submitted scope/estimate).

- Proposed collection name: `reviews` (**not created**).
- Proposed API path segment: `/admin/reviews`.
- Proposed public identifier: the human reference already used by the UI, e.g. `R-2041`, exposed as
  `id` and used in URLs.
- Internal MongoDB `_id` remains an ObjectId and is not exposed. The public `reference` has a unique
  index.
- `{reviewId}` accepts the public reference format. Exact regex requires approval; the prototype uses
  `R-<digits>`.

This keeps the current Admin `ReviewRequest.id` and URL behaviour unchanged. An internal ObjectId
decision remains open (see D-19/D-20 in the decision register).

---

## 4. Status model (proposed, not approved)

```
                 ┌──────────────┐
                 │     open     │
                 └───┬──────┬───┘
                     │      │
            approve  │      │  return / ask client
                     ▼      ▼
              ┌──────────┐ ┌───────────┐
              │ approved │ │ returned  │
              └──────────┘ └───────────┘
```

| Status     | Meaning in this proposal                                   | Terminal |
| ---------- | ---------------------------------------------------------- | -------- |
| `open`     | Editable; awaiting analyst work                            | no       |
| `approved` | Review approved in the workflow; no payment side effect    | yes      |
| `returned` | Sent back with questions/notes; no separate message thread | yes      |

These are the three statuses the current UI can render. They are **proposals derived from the
prototype**, not approved production policy. Reopening, `awaiting_client`, cancellation and archival
are unresolved (D-01/D-02).

Scope item status proposal:

| Status      | Meaning                                                    |
| ----------- | ---------------------------------------------------------- |
| `confirmed` | Analyst has confirmed the item                             |
| `assumed`   | Included with an explicit assumption/note                  |
| `excluded`  | Not part of the estimate                                   |
| `review`    | Custom feature still needs hours; approval must be blocked |

`review` is currently a UI state. The backend may store it or derive it from a custom item with
zero most-likely hours. This requires approval (D-04).

---

## 5. Endpoint summary

All endpoints are **PROPOSED** and require an authenticated, active staff session.

| #   | Method | Path                                       | Purpose                           | Draft permission                                             |
| --- | ------ | ------------------------------------------ | --------------------------------- | ------------------------------------------------------------ |
| 1   | GET    | `/api/v1/admin/reviews`                    | List/filter/sort/paginate reviews | `review.queue.view`                                          |
| 2   | GET    | `/api/v1/admin/reviews/summary`            | Open-queue counts for tabs        | `review.queue.view`                                          |
| 3   | GET    | `/api/v1/admin/reviews/options`            | Assignees and feature options     | `review.queue.view`                                          |
| 4   | GET    | `/api/v1/admin/reviews/{reviewId}`         | Full detail for drawer            | `review.detail.view`                                         |
| 5   | PATCH  | `/api/v1/admin/reviews/{reviewId}`         | Replace editable draft            | `review.scope.edit` (+ `review.assign` if owner changes)     |
| 6   | POST   | `/api/v1/admin/reviews/{reviewId}/approve` | Approve review                    | `review.approve`                                             |
| 7   | POST   | `/api/v1/admin/reviews/{reviewId}/return`  | Return/ask client                 | `review.return` or `review.clarification.request` (decision) |

Static paths (`summary`, `options`) must be registered before `/{reviewId}` in the future Express
router.

No `DELETE`, payment, notification, project-publish or user-management endpoint is part of this
contract.

---

## 6. Common conventions

### 6.1 Authentication

**Proposed:** an authenticated staff session, supplied via the approved mechanism (HttpOnly session
cookie or bearer token; see auth proposal A-01/A-02). All endpoints require:

- valid, unexpired session;
- active staff account;
- the draft permission listed for the route;
- CSRF protection if cookie-based.

Authentication failures use existing codes:

- `UNAUTHORIZED` for no/invalid session;
- `TOKEN_EXPIRED` for an expired credential/session where distinguishable;
- `FORBIDDEN` for a valid identity lacking permission or an inactive account.

### 6.2 Success envelope

Reuse `ApiResponse` / `SuccessEnvelope` unchanged:

```json
{
  "success": true,
  "statusCode": 200,
  "message": "Success",
  "data": {},
  "meta": { "page": 1, "limit": 25, "total": 4, "totalPages": 1, "hasNext": false },
  "requestId": "7d1b1a8e-..."
}
```

`meta` is present only on list responses. Single-resource responses omit it.

### 6.3 Error envelope

Reuse the existing error envelope and **existing ErrorCode values only**:

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "Validation failed",
    "requestId": "7d1b1a8e-...",
    "errors": [{ "field": "items[0].hours.m", "message": "Most likely hours are required" }]
  }
}
```

Do not introduce new error codes in Phase 4 without a shared backend decision. Use existing
`details` for non-sensitive context such as `currentVersion`/`reason`.

| Situation                                         | HTTP | Code                                     |
| ------------------------------------------------- | ---- | ---------------------------------------- |
| Missing/invalid session                           | 401  | `UNAUTHORIZED` / `TOKEN_EXPIRED`         |
| Authenticated but not allowed                     | 403  | `FORBIDDEN`                              |
| Review not found                                  | 404  | `NOT_FOUND`                              |
| Invalid id format                                 | 400  | `INVALID_ID`                             |
| Query/body schema violation                       | 400  | `VALIDATION_FAILED`                      |
| Version/state/idempotency conflict                | 409  | `CONFLICT`                               |
| Business precondition (e.g. missing custom hours) | 422  | `UNPROCESSABLE_ENTITY`                   |
| Rate limit                                        | 429  | `RATE_LIMITED`                           |
| Database unavailable                              | 503  | `SERVICE_UNAVAILABLE` / `DATABASE_ERROR` |

### 6.4 Request ids

Use the existing `X-Request-Id` / request-context middleware. Do not create a second correlation
scheme. Audit events and logs carry the same request id.

### 6.5 Validation

- Zod validates path, query and body before service work.
- Object ids/references and enum values are validated before repository access.
- Business preconditions are enforced in the service, not only in Zod.
- Field errors use dot/bracket paths (`items[0].hours.m`) as already produced by the normalizer.
- Do not trust the frontend Zod schemas as the backend boundary; mirror their intent with server
  schemas and stronger authorization/state checks.

---

## 7. Endpoint contracts

### 7.1 List reviews

`GET /api/v1/admin/reviews`

**Purpose:** open queue and recently closed table.

**Auth:** required. **Permission (draft):** `review.queue.view`.

**Query parameters**

| Name       | Type                 | Default     | Rules                                                                          |
| ---------- | -------------------- | ----------- | ------------------------------------------------------------------------------ |
| `status`   | string or comma list | `open`      | `open`, `approved`, `returned`; multiple repeated/CSV allowed for closed table |
| `type`     | enum                 | —           | `medium`, `custom`, `scope`                                                    |
| `assignee` | string               | —           | `me` or a staff id; proposed capability                                        |
| `q`        | string               | —           | 1–100 characters; searches id, project, client, company                        |
| `sort`     | enum                 | `createdAt` | `createdAt`, `updatedAt`, `slaDueAt`, `closedAt`                               |
| `order`    | enum                 | `asc`       | `asc`, `desc`                                                                  |
| `page`     | integer              | `1`         | ≥ 1                                                                            |
| `limit`    | integer              | `25`        | 1–100                                                                          |

Search `q` and `assignee=me` resolve on the server. Client-side hidden filters are not authorization.

**Response `data`:** `ReviewSummary[]`.

```json
{
  "success": true,
  "statusCode": 200,
  "message": "Success",
  "data": [
    {
      "id": "R-2041",
      "type": "medium",
      "project": "Inventory dashboard",
      "client": "Sara Ahmed",
      "company": "Northwind Traders",
      "confidence": 58,
      "status": "open",
      "language": "en",
      "owner": { "id": "65f...", "name": "Tahmina Akter" },
      "createdAt": "2026-12-07T10:00:00.000Z",
      "updatedAt": "2026-12-07T10:00:00.000Z",
      "slaDueAt": "2026-12-07T14:00:00.000Z",
      "closedAt": null,
      "closedBy": null
    }
  ],
  "meta": { "page": 1, "limit": 25, "total": 4, "totalPages": 1, "hasNext": false }
}
```

**Errors:** 400 invalid filter, 401, 403, 429, 503.

**Audit:** none for a read. Do not log search text or brief contents.

**Open questions:** default ordering; whether page or cursor; search fields/index; SLA-null ordering;
whether `assignee` is an approved filter.

### 7.2 Queue summary counts

`GET /api/v1/admin/reviews/summary`

**Purpose:** tab counts without loading every record. Counts are constrained to records the caller
may view (currently all staff with queue-view permission).

**Auth/permission:** required / `review.queue.view`.

**Response `data`:**

```json
{
  "all": 4,
  "mine": 2,
  "medium": 2,
  "custom": 1,
  "scope": 1
}
```

Only `status=open` records are counted. `mine` uses the authenticated staff id.

**Errors:** 401, 403, 429, 503. **Audit:** none.

**Open questions:** whether counts include unassigned, and whether summary must be eventual or
strongly consistent with the current list. Recommendation: compute with the same visibility filters
and return a `generatedAt` only if the UI needs staleness indication; the current UI does not.

### 7.3 Review options

`GET /api/v1/admin/reviews/options`

**Purpose:** analyst assignment list and Feature Library choices for the scope editor.

**Auth/permission:** required / `review.queue.view`.

**Response `data`:**

```json
{
  "staff": [{ "id": "65f...", "name": "Tahmina Akter", "role": "analyst" }],
  "features": [{ "key": "base", "name": "Accounts, admin panel & setup", "category": "Core" }]
}
```

Only active staff eligible for assignment are returned. Feature keys are stable identifiers; names
are display snapshots. The frontend must still allow the server to resolve canonical feature names
and hours.

**Errors:** 401, 403, 429, 503.

**Open questions:** whether Feature Library should be its own admin resource and whether analysts can
edit it; whether inactive staff remain visible in historical owners. Both are decision/API-scope
questions (D-08/D-21). Do not add financial options.

### 7.4 Get review detail

`GET /api/v1/admin/reviews/{reviewId}`

**Purpose:** render the drawer and obtain the concurrency version.

**Auth/permission:** required / `review.detail.view`.

**Response `data`:** `ReviewDetail`.

```json
{
  "id": "R-2041",
  "type": "medium",
  "project": "Inventory dashboard",
  "client": "Sara Ahmed",
  "company": "Northwind Traders",
  "confidence": 58,
  "status": "open",
  "language": "en",
  "brief": "A dashboard to track stock across three warehouses...",
  "owner": { "id": "65f...", "name": "Tahmina Akter" },
  "createdAt": "2026-12-07T10:00:00.000Z",
  "updatedAt": "2026-12-07T10:00:00.000Z",
  "slaDueAt": "2026-12-07T14:00:00.000Z",
  "closedAt": null,
  "closedBy": null,
  "note": "",
  "items": [
    {
      "id": "base-1",
      "featureKey": "base",
      "name": "Accounts, admin panel & setup",
      "status": "confirmed",
      "note": null,
      "hours": null
    },
    {
      "id": "custom-1",
      "featureKey": null,
      "name": "Lab machine result import",
      "status": "assumed",
      "note": "Not in the Feature Library",
      "hours": { "o": 10, "m": 20, "p": 35 }
    }
  ],
  "openQuestions": ["Which supplier system, and is its API documented?"],
  "answeredQuestions": [],
  "estimate": {
    "buildHours": 582,
    "low": 20400,
    "high": 30700,
    "currency": "USD"
  },
  "version": 3
}
```

**Errors:** 400 `INVALID_ID`, 401, 403, 404 `NOT_FOUND`, 429, 503.

**Audit:** none for a read. Avoid logging brief/estimate details.

### 7.5 Save scope draft

`PATCH /api/v1/admin/reviews/{reviewId}`

**Purpose:** replace the editable scope draft as one validated unit. This is the proposed mapping
for the current drawer’s **Save changes** action.

**Auth/permission:** required / `review.scope.edit`; if `ownerId` changes, additionally
`review.assign` (draft) must be enforced against the persisted owner.

**Request body (proposed):**

```json
{
  "version": 3,
  "items": [
    {
      "id": "base-1",
      "featureKey": "base",
      "name": "Accounts, admin panel & setup",
      "status": "confirmed",
      "note": null
    },
    {
      "id": "custom-1",
      "featureKey": null,
      "name": "Lab machine result import",
      "status": "assumed",
      "note": "Confirmed in call",
      "hours": { "o": 10, "m": 20, "p": 35 }
    }
  ],
  "openQuestions": ["Which lab export format?"],
  "answeredQuestions": ["Which supplier system?"],
  "note": "Scope checked with the client.",
  "ownerId": "65f..."
}
```

**Semantics**

- `PATCH` is a full replacement of the editable subset above, not a JSON merge patch.
- `version` is required and must equal the stored version.
- `items`, `openQuestions`, `answeredQuestions` and `note` are required in the request.
- `ownerId` is optional: omitted = leave unchanged; explicit `null` = unassign; a value = assign.
- `brief`, client/project identity, estimate inputs/constants and status cannot be changed here.
- For a library item, the server resolves canonical name/hours from the Feature Library; it must not
  accept an arbitrary client-provided name/hours for a known feature key.
- Custom items require O/M/P hours. Drafts may be saved with M = 0 only if the approved business rule
  allows it. Approval remains blocked (D-04).
- Unknown extra fields are rejected/stripped according to the approved Zod policy; do not silently
  accept.
- Replacing scope should increment `version` and update `updatedAt` atomically.

**Response `data`:** updated `ReviewDetail` with the new version and server-calculated estimate.

**Validation/errors**

- 400 `VALIDATION_FAILED` for schema errors with field paths.
- 409 `CONFLICT` when the version is stale or the review is closed; `details.currentVersion` may be
  included.
- 422 `UNPROCESSABLE_ENTITY` if a server business rule rejects the draft (for example an approved
  custom-hour rule).
- 404 not found.

**Audit:** proposed `review.scope.updated`, including actor, review id, changed field summary,
previous/next version, request id. Do not store the full client brief in audit payloads by default.

**Open questions:** whether brief is immutable (D-03), whether all questions/notes are editable,
whether owner changes use this endpoint or a separate assignment action, and how estimate
recalculation/versioning works (D-05/D-13).

### 7.6 Approve review

`POST /api/v1/admin/reviews/{reviewId}/approve`

**Purpose:** record the proposed review approval. **It does not mean payment release, funding,
publishing or client notification** unless separately approved (D-10/D-15).

**Auth/permission:** required / `review.approve`.

**Headers**

- `Idempotency-Key`: proposed required, opaque 16–128 characters for safe retries.
- Request id already exists.

**Request body:**

```json
{ "version": 4, "note": "Scope and hours confirmed." }
```

**Preconditions (proposed)**

1. Review exists and is `open`.
2. `version` matches.
3. Caller has `review.approve`.
4. No non-excluded custom scope item has zero most-likely hours.
5. Any additional approval rule approved by Product (open questions).

**Response `data`:** updated `ReviewDetail` with status `approved`, `closedAt`, `closedBy`,
incremented version.

**Errors:** 401, 403, 404, 409 (`CONFLICT` for stale/closed/idempotency mismatch), 422 for business
preconditions, 429, 503.

**Duplicate handling:** same actor + operation + idempotency key returns the original successful
result; same key with a different payload or review is `CONFLICT`. A different key against an
already-closed review is `CONFLICT`.

**Audit:** proposed `review.approved` with previous/next status, actor, version, note presence (not
necessarily full note), request id. Must be atomic with the state change if the approved audit
architecture uses transactions.

**Open questions:** note required? second approver? permission role? what exactly “release price”
means? no notification in Phase 4 unless separately approved.

### 7.7 Return / ask client

`POST /api/v1/admin/reviews/{reviewId}/return`

**Purpose:** current “Ask the client” behaviour: record a required note and close the review as
returned. This is **not** an email/push delivery API.

**Auth/permission:** required / `review.return` or `review.clarification.request` (draft; choose one
after D-11).

**Headers:** `Idempotency-Key` proposed required.

**Request body:**

```json
{ "version": 4, "note": "Which supplier system and API should the scope assume?" }
```

- `note` is required, trimmed, 1–2,000 characters.
- Review must be open and version must match.

**Response `data`:** updated `ReviewDetail` with status `returned`, closed fields and version.

**Errors:** same classes as approve. Missing note is 400; business/state conflict 409/422.

**Duplicate handling:** same idempotency rules as approve.

**Audit:** proposed `review.returned` event.

**Open questions:** whether return and clarification are separate concepts; whether a message thread
is required; whether notification is sent and by which subsystem (D-11/D-15).

---

## 8. Canonical schemas (proposal summary)

| Schema                | Required fields                                                                                                                                         | Notes                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `StaffRef`            | `id`, `name`, optional `role`                                                                                                                           | No email/PII unless separately allowed |
| `ReviewSummary`       | `id`, `type`, `project`, `client`, `company`, `confidence`, `status`, `language`, `owner`, `createdAt`, `updatedAt`, `slaDueAt`, `closedAt`, `closedBy` | `slaDueAt`/closed fields nullable      |
| `ReviewDetail`        | Summary + `brief`, `note`, `items`, `openQuestions`, `answeredQuestions`, `estimate`, `version`                                                         | Full drawer payload                    |
| `ScopeItem`           | `id`, `featureKey`, `name`, `status`, optional note/hours                                                                                               | Hours required for custom              |
| `ScopeHours`          | `o`, `m`, `p`                                                                                                                                           | Non-negative ints; order rule proposed |
| `ReviewEstimate`      | `buildHours`, `low`, `high`, `currency`                                                                                                                 | Server-owned snapshot; formula pending |
| `ReviewSummaryCounts` | `all`, `mine`, `medium`, `custom`, `scope`                                                                                                              | Open records only                      |
| `ReviewOptions`       | `staff`, `features`                                                                                                                                     | Active, assignable only                |
| `UpdateReviewRequest` | `version`, `items`, `openQuestions`, `answeredQuestions`, `note`, optional `ownerId`                                                                    | Full editable replacement              |
| `DecisionRequest`     | `version`, optional/required `note`                                                                                                                     | Return requires note                   |
| `PaginationMeta`      | existing backend fields                                                                                                                                 | No new envelope                        |

`id` formats: review public reference; staff id; scope item id. Exact formats require approval.

---

## 9. Proposed data model (not implemented)

```text
Review
  _id                 ObjectId
  reference           string, unique, e.g. R-2041
  type                medium | custom | scope
  status              open | approved | returned
  language            en | bn
  confidence          int 0..100 (snapshot at submission)
  projectSnapshot     { projectId?, title, clientId?, clientName, company }
  briefSnapshot       { text, language, submittedAt }
  scopeItems[]        { itemId, featureKey?, nameSnapshot, status, note?, hours? }
  estimateSnapshot    { buildHours, low, high, currency, formulaVersion? }
  openQuestions[]     string
  answeredQuestions[] string
  note                string
  ownerId             ObjectId | null
  slaDueAt            Date | null
  version             int
  createdAt/updatedAt
  closedAt/closedById | null
```

Proposed related collections:

- `Staff` — identity/role/status.
- `StaffSession` — opaque session hashes.
- `AuditEvent` — append-only actions.
- `IdempotencyRecord` — unique `{actorId, operation, key}`, request hash, result reference, TTL.
- `ReviewScopeItem` is embedded, not a separate collection.
- No financial/ledger fields.
- No soft delete in this slice; archival is unresolved. Do not add a `deleted` flag casually.

Indexes (proposal): unique `reference`; `{status, type, createdAt}`; `{status, createdAt}`;
`{ownerId, status, createdAt}`; `{status, slaDueAt}`; `{version}` not unique.

### 9.1 Consistency proposal

- Store immutable snapshots of project/client/brief/estimate that the review was based on;
  references may be added later but do not replace the snapshot (D-19).
- Use optimistic concurrency: update filter `{_id, status: "open", version}`; increment version.
- Use a transaction for approve/return where state + audit + idempotency must be consistent.
  Production already requires a replica set/sharded cluster, but this must be verified in the chosen
  deployment; development may be standalone.
- A stale version yields `CONFLICT`, not silent last-write-wins.
- Idempotency records must be unique and inside the same transaction as the state change.
- Audit writes should be append-only and use the request id.
- Estimate values are snapshots; changing the Feature Library must not rewrite historical reviews
  without an explicit recalculation action.

---

## 10. Audit and notification implications (proposal)

Review Queue actions proposed for audit:

| Action          | Event name (proposal)  | Minimum payload                                  |
| --------------- | ---------------------- | ------------------------------------------------ |
| Save draft      | `review.scope.updated` | actor, review id, version, changed field names   |
| Assign/reassign | `review.assigned`      | actor, review id, previous/next staff id         |
| Approve         | `review.approved`      | actor, review id, version, previous/next status  |
| Return          | `review.returned`      | actor, review id, version, reason/note indicator |

Do not create a notification contract here. The prototype toast is not notification delivery. If
client notification is approved later, use a durable outbox and do not make approval success depend
on SMTP/FCM availability.

---

## 11. OpenAPI deliverable and validation

- Proposed file: `docs/openapi.review-queue.proposal.yaml`.
- It is separate from the generated live `docs/openapi.json`; it is not served by `/docs`.
- Its title/version and description explicitly say “PROPOSAL — NOT IMPLEMENTED”.
- It defines every proposed path, request, response and error envelope.
- It uses proposed security schemes and draft permission extensions (`x-required-permission`) so
  reviewers can see the authorization expectation.
- No generated artifact is overwritten and no runtime route is added.

**Validation performed:** structural checks only (JSON/YAML parse, `$ref` resolution, operation and
response presence, request body coverage). No OpenAPI validator is installed in the repository, and
no dependency was added for this phase. See the Phase 3 verification report.

---

## 12. Security and reliability review of this proposal

| Area                | Proposed control                                                                  | Residual risk / verification needed                                    |
| ------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Authentication      | Every route requires an approved staff session                                    | No auth exists; deployment origin/cookie decision A-01/A-02 is open    |
| Authorization       | Route permission + service re-checks; assign is a field-level permission          | Final permission IDs and role mapping are not approved                 |
| Object-level access | Review reference is looked up server-side; no client-provided filter is trusted   | Whether staff-wide access is acceptable requires Product approval      |
| Input validation    | Zod for path/query/body, canonical library resolution, bounded array/string sizes | Exact limits and brief immutability need approval                      |
| Sensitive data      | Review brief, client/company, estimate are confidential staff data                | PII/retention policy is unknown; do not log full payloads              |
| Error leakage       | Use existing envelope; generic 401/403/5xx messages; no stack traces              | 404-vs-403 resource enumeration decision remains                       |
| Rate limiting       | Existing global limiter; add action-specific limits later                         | Thresholds require Security/Ops approval                               |
| Idempotency         | Unique actor+operation+key record; replay same result                             | Collection/TTL and transaction behavior must be implemented and tested |
| Concurrency         | Versioned conditional update; 409 with current version                            | UI conflict flow is not built                                          |
| Atomicity           | Transaction for state + audit + idempotency in production topology                | Dev may be standalone; deployment transaction support must be verified |
| Audit integrity     | Append-only events, restricted DB role, request id                                | No audit store exists; retention/export policy open                    |
| Notifications       | None in this phase; future outbox only                                            | Approval must not claim delivery before durable queueing               |
| CSRF                | Required if cookie sessions are chosen; Origin validation                         | Depends on auth/deployment decision                                    |
| Logging             | Existing redaction for auth headers/tokens/passwords                              | Future handlers must never log briefs or full request bodies           |

This proposal is not a security certification. The most important unresolved blocker is that the
backend has no authentication or authorization at all today.

---

## 13. What must be approved before implementation

1. Auth/session/deployment-origin decisions A-01/A-02.
2. Final role and permission identifiers, especially approve/assign/return.
3. Status enum/transitions and whether `returned` can reopen.
4. Scope edit restrictions, custom-hour rules and estimate ownership.
5. Approval meaning/preconditions and whether notifications or financial effects exist.
6. Idempotency and version conflict behavior.
7. Audit retention and payload policy.
8. Pagination/search/SLA decisions.

Until then, do not mount `/api/v1/admin/reviews`, do not create models, and do not connect the Admin
production repository.

---

## 14. Amendment review against approved M1 conventions (2026-12-13)

This section was added by M1-T11. It checks the proposal above against the conventions approved on
2026-12-13. It records required amendments only. It does **not** approve any Review Queue decision
(RQ-01…RQ-18 stay `OPEN`/`PROPOSED`), and it does **not** implement anything.

The proposal was written at server commit `a9eb64f`; §1 "current backend facts" predates staff and
customer authentication, the audit store and the M1 convention code.

### 14.1 Required amendments

| #   | Proposal location                                       | Current proposal                                                                                                                                                           | Approved source                                                  | Required amendment                                                                                                                                                                                                       | Blocks M5?             |
| --- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| 1   | YAML `security` (global) + `components.securitySchemes` | Global `staffSession` + `bearerAuth`; `bearerAuth` described as `opaque-or-JWT`; cookie scheme `sessionCookie`                                                             | N-DATA-01e, AUTH-15, SA-08/SA-17/SA-18                           | Remove the global `security` block and both `bearerAuth`/`sessionCookie` schemes. Use per-operation `staffBffKey` (BFF shared secret) plus `staffSession` only on authenticated operations. No cookie scheme on the API. | Yes                    |
| 2   | §7.1, §7.5–7.7; YAML `Idempotency-Key` parameter        | `Idempotency-Key` required/proposed for create/side-effect commands                                                                                                        | N-DATA-01c (**DEFERRED** to M2-T05)                              | Remove the required header and the replay/mismatch semantics until M2-T05 decides them. Do not claim idempotency support.                                                                                                | Yes                    |
| 3   | §3, §7, §8; YAML examples (`R-2041`)                    | Public `id` is the human reference `R-2041`; internal ObjectId hidden                                                                                                      | N-DATA-01a                                                       | Expose the ObjectId-derived string `id` (never `_id`). If a human reference is kept, it is a separate display field with its own unique index. Outsider links use separate random tokens, not ids.                       | Yes                    |
| 4   | §6.3 error table; §7.5–7.7                              | Stale version → `409 CONFLICT`; business precondition → `422 UNPROCESSABLE_ENTITY`                                                                                         | N-DATA-01d                                                       | Use `VERSION_CONFLICT` (409) for a stale `version` and `PRECONDITION_FAILED` (412) for a failed business precondition. `CONFLICT`/`UNPROCESSABLE_ENTITY` remain valid only where they describe something else.           | Yes                    |
| 5   | §7.4 example; §8 `ReviewEstimate`; YAML examples        | `estimate.currency: "USD"`                                                                                                                                                 | X-FIN-04 (BDT-only launch)                                       | Use the canonical money shape (`amount_minor` integer + `currency: "BDT"`); unsupported currencies are rejected. Fee/rounding/FX behaviour stays out of scope.                                                           | Yes                    |
| 6   | §5, §7; YAML `x-required-permission`                    | Per-action permissions: `review.queue.view`, `review.detail.view`, `review.scope.edit`, `review.assign`, `review.approve`, `review.return`, `review.clarification.request` | SA-16 (13 coarse permissions; only `review` covers this surface) | Map every route to the approved `review` permission, or obtain a new decision that adds per-action permissions. `review.assign` as a field-level rule is RBAC-05, still `PROPOSED`.                                      | Yes (permission model) |
| 7   | §7.1, §8                                                | List default `limit: 25`                                                                                                                                                   | N-DATA-01b + M1-T05 helper                                       | Reconcile with the shared pagination helper default `limit: 20`, max 100. Offset pagination is correct for admin tables, but the default must match the code or be documented as an endpoint override.                   | No (reconciliation)    |
| 8   | §1                                                      | "No authentication, RBAC, audit store; only `/health`"                                                                                                                     | M3/M4 (DONE)                                                     | Replace with current facts: staff/customer auth, RBAC, audit read/write and generated OpenAPI exist. This changes context only, not the contract.                                                                        | No (context)           |
| 9   | §4, §8                                                  | Status enum `open` / `approved` / `returned`                                                                                                                               | RQ-01, RQ-02 (`OPEN`)                                            | Keep as a proposal; do not treat as settled. Transitions, reopening and terminal states still need Product approval.                                                                                                     | Yes (policy)           |

### 14.2 Still unresolved — needs Mahin/Product approval before implementation

- RQ-01 / RQ-02 statuses, transitions, reopening, terminal states.
- RQ-03/RQ-11/RQ-14/RQ-15/RQ-16 assignment, approval effects, pagination, search, "assigned to me".
- RQ-05 / RQ-06 custom-hour rules and estimate ownership.
- RQ-08 / RQ-09 concurrency path and idempotency (the latter also blocked on N-DATA-01c → M2-T05).
- RQ-10 / RQ-11 approval preconditions and side effects.
- RQ-17 / RQ-18 snapshots and audit event set.
- RBAC-05 field-level `review.assign` enforcement.
- N-PLAN-01 sequencing of the Review Queue slice.

### 14.3 What this review does not change

- `docs/openapi.json` (the live generated spec) is untouched.
- No route, controller, service, repository, model, collection, permission or error code is added.
- The admin Review Queue adapter stays mock/`API_NOT_CONFIGURED`.
- `docs/openapi.review-queue.proposal.yaml` keeps its proposed path/field semantics; only its status
  banner now points here.
