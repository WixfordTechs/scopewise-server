# Idempotency (M2-T05 infrastructure)

Status (2026-12-14): **v2 executor implemented (R1); no production route is wrapped by `idempotentCommand`
yet, but every mutating staff route now declares its scope (I1 — see "Scope declaration" below).** The owner
approved the idempotency architecture with conditions (I1–I11, register Part H / I-decisions). This page describes the
approved v2 design first; the earlier v1 primitives are kept below as **legacy**, to be removed in step R5 once
every v1-only test has a stricter v2 replacement.

## v2 design (approved with conditions)

### The one invariant

A record is created **already `completed`, inside the same MongoDB transaction that commits the business
effect.** There is no persisted `processing` or `failed` state, no lease, and no release-on-disconnect. A
record exists if and only if its effect committed. Code: `src/shared/idempotency/idempotency.executor.ts`
(`IdempotencyExecutor`), route wrapper `src/shared/idempotency/idempotent-command.ts` (`idempotentCommand`).

### Scope declaration (I1)

I1 requires every non-GET route to declare whether it needs a key, and every keyed operation to name its
domain guard. This is enforced by the type, not by a convention:

- `StaffEndpoint` (`src/modules/staff-auth/staff-auth.endpoints.ts`) is a discriminated union: a `get` declares
  nothing, while `post`/`patch`/`delete` **must** carry `idempotency: IdempotencyScope`.
- `IdempotencyScope` is either
  `{ kind: "required"; domainGuard }` or `{ kind: "none"; reason }` — a command whose repeat is safe must say
  why, in a sentence, next to the route it describes.
- `tests/unit/staff-endpoint-idempotency.test.ts` re-checks all of it at runtime, so a cast, a data-driven
  registry or a JS consumer cannot bypass the rule.

Current shape of the 27 staff endpoints: 9 reads declare nothing; 18 mutations declare `none`, because each one
is naturally repeatable (a single-use token/challenge is consumed, or the operation is an idempotent set/state
transition/delete, or the duplicate is rejected with `409`). No staff command needs a key yet. The first real
`required` scopes arrive with the Review Queue commands (`approve`, `return`) in M5, which is why the guard is
part of the type now rather than retrofitted later.

### State machine

```
(absent) --[one transaction: claim + work + seal]--> completed --[expiresAt passes]--> replaceable
```

| Situation                                                | Behavior                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Work throws / is rejected                                | transaction aborts; nothing recorded; the retry executes                                                                                                                                                                                                                                                                                                       |
| Client disconnects or the 15 s timeout answers 503       | **not an input.** The work continues and commits; the retry replays. A 503/timeout means _outcome unknown: retry with the same key_                                                                                                                                                                                                                            |
| Same key, concurrent                                     | unique scope index: one winner. A loser retries with its own bounded loop and then replays (winner committed) or gets **409 + `Retry-After`** (winner still in flight, wait budget spent)                                                                                                                                                                      |
| Same key, different fingerprint                          | **422 `IDEMPOTENCY_KEY_REUSED`** once the winner has committed. While the winner is in flight a mismatch cannot be told apart from a duplicate, so the loser gets the same retryable 409                                                                                                                                                                       |
| Commit result unknown (`UnknownTransactionCommitResult`) | the commit is retried; if still unknown the executor does a **majority-read receipt lookup before any re-execution**: receipt with our `claimId` ⇒ it committed (returned as executed, `recoveredAfterAmbiguousCommit`); another claim ⇒ replay/mismatch; absent ⇒ safe to re-run (the unique key makes a still-open original conflict instead of duplicating) |
| Database unavailable for the whole wait budget           | **503 + `Retry-After`**, nothing recorded                                                                                                                                                                                                                                                                                                                      |
| Response larger than `maxResponseBytes`                  | aborted **before** commit (500): no effect, no record                                                                                                                                                                                                                                                                                                          |
| Record expired                                           | the same key is a new request; replacement is a conditional update fenced by `expiresAt <= now` and a fresh `claimId` inside the transaction                                                                                                                                                                                                                   |
| Process crash before commit                              | nothing persisted. The server may keep the open transaction until it is reaped, so a same-key retry can see conflicts for up to the server's transaction lifetime; never a duplicate                                                                                                                                                                           |

### Transaction boundary

```
authn -> authz -> rate limit -> validation (body, query) -> idempotency wrapper
   majority lookup: replay | 422 | continue
   transaction (snapshot / majority), ONE attempt per loop iteration, executor-owned retry:
      1 claim   insert record (or fenced takeover of an expired one)   <- loser fails here, before any work
      2 work    business writes, ledger lines, audit, outbox row         (no external side effects; may re-run)
      3 seal    store status, headers (allow-list), body bytes, resourceRef
   commit  -> respond with exactly the stored bytes
```

The executor deliberately does **not** use `withTransaction`: that helper retries transient errors without
bound and a lost race would spin past the request timeout (spike B4a). Wait budget defaults to
`min(5 s, REQUEST_TIMEOUT_MS / 3)` and must stay below the request timeout.

### Replay and responses (I7, P5)

- Replay returns the stored status, the allow-listed headers (`Location`, `Content-Type`) and the **byte-identical
  body**, plus `Idempotent-Replayed: true`. The body keeps the original `requestId`.
- Cookies and credentials are never stored or replayed. Non-JSON, streaming and redirect responses are not
  supported for required-idempotency operations; `204` (empty) is.
- New command endpoints return compact receipts (id, status, link); details come from `GET` (P5). Existing
  endpoint contracts are not changed.

### Fingerprint (I6)

`method + operation id + path params + canonical body + declared query`. Undeclared query parameters are rejected
(400) before any claim; declared ones are validated and canonicalized by the descriptor (`booleanFlagQuery`:
`false` ≡ absent). The algorithm is versioned (`fpVersion`; a record is always compared with the function of its
own version; an unknown version is an error, not a mismatch). Headers are never fingerprinted.

### Operation classes (I3 conditions — exact definitions)

| Class                    | Definition                                                                                                                                                                                                                                                                                                                                                                                | Idempotency                                                                  | Status                                                              |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| **T — transactional**    | every effect of the operation is a write to this MongoDB deployment that can join one transaction: state change, ledger lines, audit event, outbox row                                                                                                                                                                                                                                    | **required**; claim + work + seal in one transaction via `idempotentCommand` | implemented (R1)                                                    |
| **I — intent**           | the operation needs an external system (payment provider, bank). The HTTP command commits only a **durable intent + receipt + outbox command** using the Class T mechanism and answers `202`; a worker calls the provider **outside any transaction** with a provider-side idempotency key derived from the entity id; the result is applied by a compare-and-set on the entity `version` | required; the HTTP part is Class T                                           | **not implemented** — waits for the provider flow (M14-T06/T07/T10) |
| N — naturally idempotent | repeating has no further effect (e.g. preference `PATCH`, delete-session)                                                                                                                                                                                                                                                                                                                 | none; document the repeat behavior                                           | per-route classification (R3)                                       |
| X — excluded             | returns or consumes secrets, unauthenticated, webhooks (the provider event id is the key)                                                                                                                                                                                                                                                                                                 | none, with a written reason                                                  | per-route classification (R3)                                       |

Financial operations (P1): funding, release, refund, payout, introduction fee. Retention classes (P3,
provisional): `standard` 24 h, `financial` 72 h — **replay retention only**.

### Financial uniqueness is independent of retention (INV-6)

The idempotency record protects client retries inside a window. It is never the protection against a duplicate
debit, credit, payout or refund. Every financial operation must carry its **own immutable, operation-specific
business key**, enforced by a unique index (and a compare-and-set on `version` for state transitions), written in
the same transaction as the effect:

- derived from server-generated entity identifiers, **never** from the client `Idempotency-Key`;
- immutable and unique per business intent, so two different client keys for one intent produce one effect and a
  retry after expiry returns the existing entity;
- webhooks/events deduplicated by the provider's unique event id; provider calls carry a provider-side
  idempotency key derived from the entity id.

The concrete key for each of funding, release, refund, payout and introduction fee is **not defined yet**: the
money entities and the ledger do not exist (M14-T03/T05 are blocked on X-FIN-04). They must be derived from those
entities when the ledger is designed and recorded here and in the register; this page does not invent them.
`tests/db/idempotency-executor.db.test.ts` proves the executor itself stays correct with a stand-in unique key
(expiry, and two different keys for one intent).

### Cleanup and observability (I11 conditions)

TTL on `expiresAt` is a backstop only; expiry is decided in code. The executor emits events to an optional
`observer` (`executed`, `replayed`, `conflict_retry`, `infra_retry`, `ambiguous_commit_recovered`,
`ambiguous_commit_reexecute`, `in_flight_budget_exhausted`, `unavailable`, `oversize`). **Metrics, alerts and
operational dashboards are not wired yet and are required before production rollout.**

### Verification status and what is still UNVERIFIED

Proven (single node, and a 3-member step-down, on real MongoDB 8.2.6): same-key concurrency, lost commit
acknowledgement via a real TCP fault, receipt recovery, byte-identical replay through the real middleware chain,
authn → authz → validation → idempotency ordering. Evidence: `pnpm test:db` (`idempotency-executor`,
`idempotency-command-http`) and `pnpm test:db:spike`.

**UNVERIFIED — must be closed before production rollout:** multi-node network partition without a primary
step-down; behavior at the _actual configured_ `transactionLifetimeLimitSeconds` of the target MongoDB (never
assume 60 s; spikes used 3–5 s) including crash recovery at that limit; half-open TCP connections; production-scale
throughput and sharding; integration on real production routes (only test routes exist); the Class I provider
flow; production `fpVersion` tests; metrics and alerting.

## Legacy v1 primitives (to be removed in R5)

## What is implemented

| Piece                                                        | Where                                                                                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Record model + unique scope index + TTL backstop             | `src/shared/idempotency/idempotency.model.ts`                                                                       |
| Canonical fingerprint (sorted-key SHA-256, hash only stored) | `fingerprintPayload`                                                                                                |
| Atomic claim / complete / fail / find                        | `src/shared/idempotency/idempotency.service.ts`                                                                     |
| Same-transaction claim+business write                        | `claimInTransaction` (one `withTransaction`)                                                                        |
| Error codes                                                  | `IDEMPOTENCY_KEY_REQUIRED` (400), `IDEMPOTENCY_KEY_REUSED` (422) in the registry                                    |
| Opt-in middleware factory                                    | `src/middleware/idempotency.middleware.ts` — mount per route as `idempotency("operation.id")` **after** authn/authz |

Guarantees proven by `tests/db/idempotency.db.test.ts` and
`tests/db/idempotency-http.db.test.ts` (counts: 13 + 11):

- Exactly one concurrent caller executes; others get replay (completed),
  409 (in progress) or 422 (payload mismatch).
- Scope is `(actorType, actorId, operationId, apiVersion, key)` — actor
  comes from server session context (`req.staff`/`req.customer`), never
  client input.
- Fingerprint covers method + path params + JSON body. Headers are
  excluded (volatile and secret-bearing).
- Replay returns stored status+body with `Idempotent-Replayed: true`.
  Only body is captured — `Set-Cookie` and credential headers are never
  stored or replayed.
- Authorization re-runs before replay (middleware order: authn → authz →
  idempotency), so a role revoked after the first call gets 403, not a
  replay.
- A **failed** attempt is retryable with the same key and payload: the
  record is taken over atomically (one winner under concurrency). A
  different payload after a failure is still `422` key reuse.
- Completion is guarded by a per-claim `claimId`, so a claimant whose
  record expired and was taken over can never overwrite the newer
  claimant's stored response (verified with an injected expiry).
- Every success is recorded, including responses that never call
  `res.json` (204/304/streams), so a retry cannot repeat a completed
  operation; non-2xx responses are recorded as failed for retry. Only a
  JSON body is captured, so replaying a non-JSON 2xx returns the stored
  status with no body — routes using the middleware are expected to
  respond with JSON.
- Replacing an expired record clears the previous `responseStatus`/
  `responseBody`: a stored response never outlives its retention window.
- Fingerprinting is total: an absent body hashes deterministically
  instead of throwing.

## Expiration — the part TTL does not solve

MongoDB's TTL monitor deletes expired records asynchronously with **no
timing guarantee**. Correctness therefore never depends on deletion:

1. Claim inserts under the unique index.
2. On duplicate-key, the service resolves against the existing record.
3. If `expiresAt <= now`, it atomically replaces the record with a
   conditional `findOneAndUpdate({_id, expiresAt<=now, payloadHash})`.
   Exactly one racer wins; losers re-read and resolve against the fresh
   record (replay / mismatch / in-progress).
4. TTL index is cleanup backstop only.

Inside a transaction, a duplicate-key error aborts the transaction
(MongoDB semantics): callers must claim first and treat the abort as a
lost race — never continue querying or retry business writes inside the
aborted transaction. The middleware claims _outside_ any caller
transaction; route handlers needing claim+business atomicity use
`claimInTransaction` explicitly and keep external side effects out of
the callback.

## Never replay secrets

Operations that mint one-time secrets (2FA recovery codes, invite/reset
tokens, session tokens) must **not** be declared idempotency-required
operations: their responses are replayable by design. Exclude them at
approval time, or store those responses redacted (decision pending).

## Task status (M2-T05)

| Criterion                                                                                   | Status                                         |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| v2 executor: bounded retry, atomic claim+work+seal, receipt recovery, byte-identical replay | implemented, tested (R1)                       |
| Route wrapper with ordering, strict query, fingerprint                                      | implemented, tested (R1)                       |
| Registry classification of the 34 existing non-GET routes (R3)                              | **not started**                                |
| OpenAPI `Idempotency-Key` / `Idempotent-Replayed` for required operations (R4)              | **not started** (no required operation exists) |
| Removal of legacy v1 service/middleware and its superseded tests (R5)                       | **not started**                                |
| Metrics, alerting, production fpVersion tests, partition test, lifetime-limit test          | **required before production rollout**         |
| Class I provider behavior                                                                   | **not implemented** (waits for M14)            |

Legacy v1 limitation, superseded by v2: stored replay bodies were not size-capped and a `failed`/`processing`
state existed; v2 caps responses and has neither state.
