# ScopeWise — MongoDB Schema and Index Proposals (M1-T06)

> **Task:** M1-T06 · **Status:** proposals only, produced 2026-12-13 · Companion to [domain-model.md](./domain-model.md) and [data-ownership-map.md](./data-ownership-map.md).
>
> **Approved basis (N-DATA-01a, owner Mahin, 2026-12-13):** internal identifiers are MongoDB `ObjectId`; the API exposes them as strings.
> **Everything else here is engineering proposal, not a decision.** Pagination style (`N-DATA-01b`) and the error-code rules (`N-DATA-01d`) were **approved 2026-12-13** and are now implemented in `src/shared/http/pagination.ts` and `src/shared/errors/error.codes.ts`; idempotency (`N-DATA-01c`) is **deferred to M2-T05**; marketplace taxonomy (`X-MKT-01`) and messaging/contact policy (`X-MSG-01`) remain **pending**; no proposal below depends on them, and none of them is treated as settled.
> Money shapes are decided (X-FIN-04, 2026-12-13): `{ amount_minor: integer, currency: "BDT" }`, minor units per currency registry, launch scope BDT only — see [ADR 0002](./adr/0002-money-representation.md). Rounding, sign, ledger-direction and FX rules stay deferred, so no money schema may be written without them.

---

## 1. Identifier strategy (approved) and how it is applied today

**Storage.** Every document uses Mongoose's default `ObjectId` for `_id`. No collection overrides `_id` with a custom value except the deliberately string-keyed infrastructure rows (`rate_limits`, `job_leases`, `staff_login_attempts`, `user_login_attempts`, `user_verification_codes`, which is keyed by the user id). Those are internal and never appear in an API response.

**Serialization.** The verified convention is explicit mapping in the presenter/controller layer, not a global transform:

```ts
// src/modules/staff-auth/controllers/staff-management.controller.ts:25 and ~20 other call sites
id: staff._id.toString(),
```

- There is **no** `toJSON`/`toObject` transform configured anywhere (`grep -n "toJSON|transform" src/config src/shared` → no match), so a raw document that escaped a mapper would serialise `_id` as an object and leak it.
- Inbound ids are validated once, in `BaseRepository`, which throws `InvalidIdError` (`INVALID_ID`) for a malformed string instead of letting Mongoose cast silently.

**Proposals for this section**

| #    | Proposal                                                                                                                                                                         | Rationale                                                                                                   | Status                  |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------- |
| ID-1 | One shared helper (`toApiId(doc)` / `toApiIds(docs)`) in `src/shared/http/` that returns `{ id, ...fields }` and never `_id`, `__v`, `createdAt` unless the response declares it | removes 20+ hand-written `.toString()` calls that can drift; makes "never leak `_id`" testable in one place | PROPOSED (not approved) |
| ID-2 | A shared Zod `objectIdSchema` used for every path/query/body id, mapping failure to the existing `INVALID_ID` code                                                               | one validation shape; already what `BaseRepository` assumes                                                 | PROPOSED                |
| ID-3 | Add a test that walks every documented 200 response schema and fails if a payload contains `_id`                                                                                 | closes the gap left by having no global transform                                                           | PROPOSED                |
| ID-4 | Keep Mongo `ObjectId` ordering out of any business logic (no "newer id wins", no id-derived sorting)                                                                             | ObjectIds embed a timestamp and are roughly ordered; relying on that is an accidental rule                  | PROPOSED                |
| ID-5 | Do **not** expose ids of internal infrastructure collections (`job_leases`, `rate_limits`, login attempts, verification codes) through any route                                 | they are not domain ids and have no authorization story                                                     | PROPOSED                |

**Explicitly not decided here:** whether a _separate_ opaque public id is ever needed (the N-DATA-01a alternative). The owner's answer fixes ObjectId-as-id; if a later feature needs unguessable ids (guest links, file links), those are **capability tokens stored hashed**, not ids — the existing token pattern already does this (`staff_tokens`, `user_tokens`, session `tokenHash`).

---

## 2. Relationship strategy

| Rule                                                                   | Detail                                                                                                    | Evidence                                     |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| References are `ObjectId` with `ref`, never DBRef                      | `staffId`, `userId`, `actorId`, `targetId`, `ownerId`                                                     | all 16 models                                |
| No `populate` inside repositories                                      | "Deliberately **not** included: `populate` and `lean` helpers"                                            | `src/repositories/base.repository.ts` header |
| Unbounded children are their own collection with the parent id indexed | `staff_sessions`, `user_sessions`, `staff_tokens`, `user_tokens`                                          | models                                       |
| Bounded, always-read-together data may be embedded                     | `users.preferences` (single object, no defaults on nested paths so a partial update cannot fill the rest) | `user.model.ts`                              |
| Counter/summary data is never embedded as truth                        | wallet/overview values must be projections, not stored totals                                             | §11 rules 1–3                                |
| Snapshot fields are decided per entity, never assumed                  | `RQ-17` OPEN                                                                                              | master plan §10                              |

**Proposal:** for every future parent→child pair, the child collection carries the parent id as the **leading** field in its primary compound index (child lists are always "all X of parent Y, newest first"). This is what `staff_sessions.staffId` + `expiresAt` already does.

### 2.1 Snapshot vs reference (decision-dependent)

`ReviewRequest`, `Estimate`, `Bid`, `Review` and `Dispute` all display the name of a client/agency/company that can change later. Two shapes exist:

- `ref` only → cheap, but historical screens change when the source is renamed.
- `ref` + immutable `{ name, company }` snapshot → history is stable, at the cost of duplicated strings.

`RQ-17` and `X-MKT-03` own that choice. **Proposal:** default to `ref` + explicit `displaySnapshot` sub-document only for records that are shown after they are closed (ReviewRequest, Estimate, Invoice, Review, Dispute), and never for mutable working records.

---

## 3. Unique constraints

### 3.1 Existing (implemented, enforced by indexes)

Eleven declared unique indexes, plus the natural `_id` keys of the infrastructure collections (`rate_limits`, `job_leases`, login attempts, verification codes).

| Collection                                                         | Unique key                                      | Purpose                                                                   |
| ------------------------------------------------------------------ | ----------------------------------------------- | ------------------------------------------------------------------------- |
| `staff`                                                            | `email`                                         | one staff account per normalised email (AUTH-01)                          |
| `users`                                                            | `email`                                         | one customer account per email                                            |
| `users`                                                            | `googleSubject` **partial** (`$type: "string"`) | one account per Google subject, while allowing many documents without one |
| `staff_sessions`                                                   | `tokenHash`                                     | a token identifies exactly one session                                    |
| `user_sessions`                                                    | `tokenHash`                                     | same                                                                      |
| `staff_tokens`                                                     | `tokenHash`                                     | single-use token identity                                                 |
| `user_tokens`                                                      | `tokenHash`                                     | same                                                                      |
| `staff_two_factor_challenges`                                      | `tokenHash`                                     | challenge identity                                                        |
| `user_roles`                                                       | `(userId, role)`                                | one row per role, no duplicates (UA-02)                                   |
| `media`                                                            | `publicId`                                      | one asset tracked once                                                    |
| `devicetokens`                                                     | `token`                                         | one row per installation (a shared device transfers, not duplicates)      |
| `audit_events`                                                     | none (append-only by design)                    | —                                                                         |
| `rate_limits` / `job_leases` / login attempts / verification codes | `_id`                                           | natural key                                                               |

### 3.2 Proposed unique keys for future collections

Marked PROPOSED; each is justified by a rule that already exists or is referenced, and none contradicts a pending decision.

| Collection             | Proposed unique key                    | Why                                                                                                          |
| ---------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `idempotency_records`  | `(actorId, operation, key)`            | the only shape that makes "same key + same body ⇒ same result" enforceable (`N-DATA-01c`, `RQ-09` — pending) |
| `user_roles`           | already `(userId, role)`               | UA-02                                                                                                        |
| `connections`          | `(listingId, agencyId)`                | a client approves one agency once per listing                                                                |
| `introduction_records` | `(connectionId)`                       | fee is charged once per connection (BID-07)                                                                  |
| `bids`                 | `(listingId, agencyId, version)`       | one version number per agency per listing                                                                    |
| `ledger_entries`       | `(commandId, sequence)`                | each ledger write is attributable to exactly one command step                                                |
| `invoices`             | `(number)`                             | invoice numbering is a legal identifier (N-FIN-05 pending)                                                   |
| `media` resource link  | `(resourceType, resourceId, publicId)` | one asset linked to one resource once                                                                        |
| `shortlists`           | `(listingId, agencyId)`                | no duplicate shortlist rows; the ≤3 rule is policy, checked in the service                                   |
| `reviews`              | `(projectId, authorId)`                | one review per author per project (X-MKT-03 pending)                                                         |

**Do not add** unique indexes for email+role or "one active subscription per agency" until the owning policy exists: a wrong unique index is a data-loss bug, not a validation error.

---

## 4. Index proposals

### 4.1 Existing indexes and the query that justifies each

| Collection                    | Index                                                                                             | Query pattern                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `audit_events`                | `{ createdAt: -1 }`                                                                               | newest-first audit page (AUDIT-08 read API)                          |
| `audit_events`                | `{ event: 1, createdAt: -1 }`                                                                     | filter by event type, newest first                                   |
| `audit_events`                | `{ actorId: 1, createdAt: -1 }`                                                                   | "what did this staff member do"                                      |
| `audit_events`                | `{ targetId: 1, createdAt: -1 }`                                                                  | "what happened to this person"                                       |
| `audit_events`                | `{ actorEmailHash: 1, createdAt: -1 }` sparse                                                     | failed-login lookup after the email was hashed (DS-05)               |
| `staff`                       | `{ email: 1 }` unique                                                                             | sign-in and invitation lookup                                        |
| `staff`                       | `{ role: 1, status: 1 }`                                                                          | "active admins" guard (last-admin rule), staff list filters          |
| `staff_sessions`              | `{ tokenHash: 1 }` unique                                                                         | authenticate every request                                           |
| `staff_sessions`              | `{ staffId: 1 }`                                                                                  | session list, revoke-all                                             |
| `staff_sessions`              | `{ expiresAt: 1 }` TTL                                                                            | automatic expiry cleanup                                             |
| `staff_tokens`                | `{ tokenHash: 1 }` unique; `{ staffId: 1, purpose: 1 }`; `{ expiresAt }` TTL                      | invite/reset lookup, resend checks, cleanup                          |
| `staff_two_factor_challenges` | `{ tokenHash }` unique; `{ staffId }`; `{ expiresAt }` TTL                                        | challenge lookup + cleanup                                           |
| `staff_login_attempts`        | `_id` + `{ expiresAt }` TTL                                                                       | throttle counters                                                    |
| `users`                       | `{ email: 1 }` unique; `{ googleSubject: 1 }` unique partial; `{ deletionScheduledAt: 1 }` sparse | sign-in, Google linking, erase job scan                              |
| `user_sessions`               | `{ tokenHash }` unique; `{ userId: 1 }`; `{ expiresAt }` TTL                                      | same as staff sessions                                               |
| `user_tokens`                 | `{ tokenHash }` unique; `{ userId: 1, purpose: 1 }`; `{ expiresAt }` TTL                          | reset/export links                                                   |
| `user_verification_codes`     | `_id` (= userId) + `{ purgeAt }` TTL                                                              | pending-account code                                                 |
| `user_login_attempts`         | `_id` + `{ expiresAt }` TTL                                                                       | throttle                                                             |
| `user_roles`                  | `{ userId: 1, role: 1 }` unique                                                                   | role resolution on every authenticated customer request              |
| `media`                       | `{ publicId }` unique; `{ scope: 1 }`; `{ ownerId: 1 }`; `{ status: 1, updatedAt: 1 }`            | upload/dedupe, folder browse, owner list, tombstone sweep            |
| `devicetokens`                | `{ token: 1 }` unique; `{ ownerId: 1, active: 1 }`                                                | registration transfer, "send to every active device of these owners" |
| `job_leases`                  | `_id` (job name)                                                                                  | lease acquisition                                                    |
| `rate_limits`                 | `_id` + `{ resetAt }` TTL                                                                         | counter increment                                                    |

### 4.2 Proposed indexes for future collections

Only where a query pattern is already evidenced by a screen or an approved rule. Every index carries a cost (write amplification, memory); none is added "just in case".

| Collection              | Proposed index                                                      | Pattern it serves                                                  | Notes                                                                |
| ----------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `projects`              | `{ ownerId: 1, status: 1, updatedAt: -1 }`                          | client "my projects" list, filtered by status                      | equality → equality → sort (ESR)                                     |
| `listings`              | `{ status: 1, publishedAt: -1 }`                                    | marketplace browse of live listings                                |                                                                      |
| `listings`              | `{ "scope.stack": 1, status: 1 }`                                   | eligibility/stack filter                                           | multikey; ordering matters (see 4.3)                                 |
| `bids`                  | `{ listingId: 1, agencyId: 1, version: -1 }` unique                 | agency's own bids on a listing, latest first                       |                                                                      |
| `bids`                  | `{ listingId: 1, status: 1, createdAt: -1 }`                        | client comparison view                                             |                                                                      |
| `conversations`         | `{ "participantIds": 1, lastMessageAt: -1 }`                        | inbox list for a participant                                       | multikey + sort                                                      |
| `messages`              | `{ conversationId: 1, createdAt: -1 }`                              | thread page (append-heavy: this is the cursor case)                |                                                                      |
| `notifications`         | `{ recipientId: 1, readAt: 1, createdAt: -1 }`                      | bell + unread count                                                |                                                                      |
| `outbox`                | `{ status: 1, nextAttemptAt: 1 }`                                   | dispatcher scan                                                    | partial on `status != "sent"`                                        |
| `review_requests`       | `{ status: 1, createdAt: 1 }`                                       | queue default sort (RQ-14 `PROPOSED`: page/limit, `createdAt asc`) | index order follows the proposed default; revisit if `RQ-14` changes |
| `review_requests`       | `{ ownerId: 1, status: 1 }`                                         | "assigned to me" (RQ-16 `PROPOSED`)                                |                                                                      |
| `estimates`             | `{ scopeVersionId: 1 }`; `{ clientId: 1, createdAt: -1 }`           | estimate history for a scope / for a client                        | immutable snapshots                                                  |
| `feature_library_items` | `{ version: 1, key: 1 }` unique                                     | versioned library lookup                                           | the _version_ is part of the key, never overwritten                  |
| `ledger_entries`        | `{ accountId: 1, createdAt: -1 }`; `{ commandId: 1 }`               | account statement, command reconciliation                          | append-only; no updates                                              |
| `ledger_accounts`       | `{ code: 1 }` unique                                                | chart of accounts                                                  |                                                                      |
| `payouts`               | `{ status: 1, requestedAt: 1 }`                                     | admin queue (oldest first)                                         |                                                                      |
| `disputes`              | `{ status: 1, openedAt: -1 }`; `{ fundId: 1 }`                      | admin tabs, "dispute for this milestone"                           |                                                                      |
| `media_links`           | `{ resourceType: 1, resourceId: 1 }`                                | files of a project/message                                         |                                                                      |
| `quotes`                | `{ agencyId: 1, status: 1, updatedAt: -1 }`                         | agency quotations list                                             |                                                                      |
| `proposal_links`        | `{ tokenHash: 1 }` unique; `{ quoteId: 1 }`; `{ expiresAt: 1 }` TTL | guest capability lookup                                            | capability tokens are stored hashed, like sessions                   |
| `reviews`               | `{ agencyId: 1, publishedAt: -1 }`                                  | public profile reviews                                             |                                                                      |
| `platform_settings`     | `{ key: 1, version: -1 }` unique on `(key, version)`                | versioned legal text/templates                                     | never update in place                                                |

### 4.3 Compound index ordering rationale

Use equality → sort → range (ESR), and put the field that shrinks the candidate set first.

1. `{ ownerId: 1, status: 1, updatedAt: -1 }` — a client's own projects (equality), filtered by status (equality), newest first (sort). Reversing it to `{ status, ownerId }` would force the sort in memory for every client.
2. `{ recipientId: 1, readAt: 1, createdAt: -1 }` — the bell asks "unread for me" (two equalities) and then sorts by time. Keeping `readAt` before `createdAt` lets one index serve both "all" and "unread only".
3. `{ listingId: 1, status: 1, createdAt: -1 }` vs `{ status: 1, listingId: 1 }` — comparison always scopes to one listing, so `listingId` must lead.
4. Multikey fields (`"scope.stack"`) go **after** the selective scalar filter, because a multikey field multiplies index entries per document.
5. Sort direction is fixed per index; a list endpoint that silently accepts `sort` from the client defeats the index. Proposal: allow only declared sorts, each with its own index.

### 4.4 Sparse / partial / TTL indexes

| Type                    | Where                                                                         | Why                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Partial unique (exists) | `users.googleSubject` (`$type: "string"`)                                     | most accounts have no Google subject; a plain unique index would treat every missing value as a collision |
| Sparse (exists)         | `audit_events.actorEmailHash`                                                 | staff events have no hash; customer events have no plain email                                            |
| Sparse (exists)         | `users.deletionScheduledAt`                                                   | only a small subset is scheduled for deletion; the erase job scans this                                   |
| TTL (exists)            | sessions, tokens, challenges, verification codes, rate limits                 | expiry is data, not a job                                                                                 |
| Proposed partial        | `outbox` on `{ status: 1 }` where `status != "sent"`                          | the dispatcher only ever queries pending work; a full index grows with history                            |
| Proposed partial        | `bids` on `{ status: 1 }` where `status != "removed"` for the comparison view | removed bids keep history but leave the hot path                                                          |
| **Do not use TTL**      | audit events, ledger entries, invoices, reviews                               | retention is a legal rule (SA-23, N-FIN-04), not an index                                                 |

### 4.5 Rejected / deferred proposals

- **Text index for search** (marketplace, admin global search): rejected for now. MongoDB text search has no per-field weighting control strong enough for the ranking rules, and `X-MKT-01`/`RBAC-07` are pending. Revisit with the ranking decision; an Atlas Search index or a separate search store is the likely answer.
- **Wildcard index**: rejected — hides the query shape and cannot be reasoned about for scoping.
- **Index on `createdAt` alone for every collection**: rejected — every list is scoped by owner/status first, so a single-field index would be dead weight.
- **Hashed index for random distribution**: not needed at current write volumes.

---

## 5. Ownership and tenant scoping

- **No tenant model exists and none is proposed.** The admin UI's `Tenant` record is demo data (see domain model §14). Introducing `tenantId` without a product decision would create an unenforced partitioning rule.
- **Staff access is staff-wide (SA-19, approved).** A permission applies to all records; assignment is not an access boundary. Therefore staff queries are **not** scoped by an owner field — filters like "assigned to me" (`RQ-16`, PROPOSED) are convenience filters, never authorization.
- **Customer access is ownership-based** via `user_roles.role` plus an `ownerId`/`clientId`/`agencyId` on the record. The policy helpers exist (`src/modules/user-auth/policy/customer-policy.ts`); every customer route must use them rather than comparing ids inline.
- **Agency team members** do not exist (UA-03), so an agency record is owned by exactly one user for now. Any proposal that indexes `agencyId` should assume a future membership table and therefore keep authorization in the policy layer, not in the index.
- **Guest capability rows** (`proposal_links`, future guest links) are authorized by the token, never by an id in the URL.

---

## 6. Transaction boundaries

**Current rule (approved by SA-24 and implemented):** a state change, its audit event and (once built) its idempotency record are written in **one** `withTransaction` block. Snapshot read concern + majority write concern (`src/shared/database/transaction.ts`). Every `BaseRepository` method accepts `{ session }`.

Proposed boundaries for future commands — each is one transaction:

| Command                                 | Writes in the same transaction                                       | Notes                                                                      |
| --------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Any staff/customer mutation (exists)    | document + `audit_events`                                            | implemented                                                                |
| Invite accept / password reset (exists) | token consumption + staff update + sessions revoke + audit           | implemented                                                                |
| Scope lock / version bump               | scope version + items + audit                                        | new version, never an in-place edit                                        |
| Estimate creation                       | estimate snapshot + audit                                            | immutable                                                                  |
| Review approve/return                   | review state + version bump + audit + idempotency record             | RQ-09/`N-DATA-01c` pending                                                 |
| Bid create/revise                       | bid + version + audit + idempotency record                           | one transaction, unique `(listing, agency, version)`                       |
| Connection approval + introduction fee  | connection + introduction record + ledger entry + audit              | the fee must not exist without the connection                              |
| Milestone fund / release / refund       | milestone money state + ledger entry/entries + audit (+ idempotency) | ledger sums must be checked inside the transaction                         |
| Payout approval                         | withdrawal state + ledger entry + audit                              | privileged, admin-only                                                     |
| Account erase (exists)                  | user anonymisation + token/session deletion + audit                  | implemented with a grace period                                            |
| Outbox dispatch                         | outbox row claim + attempt record                                    | **not** in the business transaction; it is a separate claim-then-send loop |

Not transactional by design: media upload to Cloudinary (external), email delivery, push delivery. Those follow the existing tombstone/outbox pattern (record first, do the external call, converge later).

---

## 7. Operation and deploy notes

- `autoIndex` is **off** in production. Index creation is a deploy step: `pnpm indexes:sync` (create-only, never drops) and `pnpm indexes:check`; production refuses to boot while a declared index is missing (`INDEX_CHECK_ON_START`). Procedure: [mongodb-production-setup.md](./mongodb-production-setup.md).
- Every new model must be imported in `src/shared/database/models.ts`; a test fails otherwise, so an index cannot be silently skipped.
- Seeds stay explicit scripts (`pnpm seed:staff`); no data migration tool exists yet. The first field rename will need one.

---

## 8. Unresolved schema questions

| #   | Question                                                                               | Owner decision                                                                                                                                | Effect if guessed wrong                                                                              |
| --- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 1   | Cursor or offset pagination, and which endpoints use which                             | `N-DATA-01b` (**decided 2026-12-13:** per-endpoint, offset for admin tables, cursor for append-heavy)                                         | index order and "stable sort with `_id` tie-breaker" differ; changing later touches every list query |
| 2   | Which operations require `Idempotency-Key`, and the retention window                   | `N-DATA-01c` (**deferred to M2-T05**)                                                                                                         | the record's scope key and TTL cannot be fixed                                                       |
| 3   | New error codes for conflict/idempotency/precondition                                  | `N-DATA-01d` (**decided 2026-12-13:** registry + `VERSION_CONFLICT`, `PRECONDITION_FAILED`; idempotency codes registered, route use deferred) | schemas are unaffected, but contract tests are                                                       |
| 4   | Optimistic `version` field on shared records                                           | `RQ-08` (PROPOSED)                                                                                                                            | adding it to populated collections is a migration                                                    |
| 5   | Snapshot vs reference per entity                                                       | `RQ-17`, `X-MKT-03`                                                                                                                           | duplicated or missing history                                                                        |
| 6   | Money representation, currencies, rounding                                             | `X-FIN-04` (**decided 2026-12-13:** integer minor units + BDT-only launch; rounding/sign/ledger/FX still deferred)                            | every FIN schema field changes                                                                       |
| 7   | Confidential file storage and signed access                                            | `X-FILE-02` (OPEN)                                                                                                                            | `media.url` may have to become a private reference                                                   |
| 8   | Taxonomy shape (category → subcategory → specialization was recommended, not approved) | `X-MKT-01` (pending)                                                                                                                          | listing/bid filters and the multikey index                                                           |
| 9   | Whether contact data is stripped before storage or blocked on write                    | `X-MSG-01` (pending)                                                                                                                          | message/profile schemas and the audit of blocked attempts                                            |
| 10  | Retention per entity                                                                   | `N-FILE-01`, `AUDIT-06` (approved 1 year for audit)                                                                                           | TTL vs job-based deletion                                                                            |
| 11  | Whether `devicetokens` should be renamed to `device_tokens`                            | engineering (cheap now, migration later)                                                                                                      | a pointless migration once rows exist                                                                |

---

## 9. Findings

1. **`devicetokens` is the only collection that breaks snake_case.** Rename before M12 writes real rows (`devicetokens` → `device_tokens`), or accept the inconsistency permanently.
2. **No `version` field exists anywhere**, while the plan's optimistic-concurrency rule (`RQ-08`) expects one. Decide before M5, because retrofitting needs a migration.
3. **No global serialiser**, so `_id` leakage depends on every controller remembering `.toString()`. Proposal ID-1/ID-3 closes this cheaply.
4. **`media.url` is a public URL** and `ownerId` is optional; both must change before any file route ships (`X-FILE-02`).
5. **Two string-keyed infrastructure collections** (`rate_limits`, `job_leases`) are fine, but their `_id` values must never be accepted from a request body.
6. **`audit_events` has no unique constraint by design**; duplicate events are possible if a mutation is retried without idempotency. That is another argument for building `N-DATA-01c` before money.
7. **Index count is low (fine).** Every existing index has a named query behind it; there are no speculative indexes to remove.

---

## 10. Verification

| Check                    | Command / source                                                                                      | Result                                                              |
| ------------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Registered models        | `src/shared/database/models.ts` + temporary registry dump script (deleted)                            | 16 models / 16 collections                                          |
| Index declarations       | direct read of every `*.model.ts`                                                                     | as tabulated                                                        |
| Index tooling + tests    | `pnpm test:db` (`tests/db/indexes.db.test.ts`) recorded in the plan (M1-T12)                          | creates all, restores a dropped unique index, keeps unknown indexes |
| Startup guard            | `INDEX_CHECK_ON_START` in `src/config/env/schema.ts`, deployed per `docs/mongodb-production-setup.md` | production refuses to boot with a missing index                     |
| Transaction helper       | `src/shared/database/transaction.ts`; DB tests for commit/rollback/unique-violation                   | pass                                                                |
| Serialization convention | `grep -n "_id.toString()"` in controllers/services                                                    | 20+ explicit mappings, no global transform                          |
| Baseline suite           | `pnpm verify` at HEAD `d34b782`                                                                       | 24 files / 217 tests pass                                           |

No code, model or index was changed by this task.
