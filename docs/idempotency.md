# Idempotency (M2-T05 infrastructure)

Status: **infrastructure implemented, route semantics pending approval.**
The store, claim/replay primitives and an opt-in middleware exist and are
tested. No production route uses them yet: which operations require a key,
retention duration and the replay/error contract are N-DATA-01c decisions
still awaiting owner approval (RQ-09 Review Queue specifics are separate
and remain OPEN in M5).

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

## Pending owner approval (N-DATA-01c)

- Operation scope list (which routes get the middleware; money endpoints
  are expected to require it).
- Retention window (infrastructure default 24h is not yet approved policy).
- Unauthenticated operations stay excluded (proposal) until decided.
- RQ-09 Review Queue specifics (M5, separate).

Until then the middleware is available, tested, and intentionally
mounted on **no** production route.

## Task status (M2-T05)

| Criterion                                                         | Status                                           |
| ----------------------------------------------------------------- | ------------------------------------------------ |
| Store, claim/replay primitives, atomic expiry takeover            | DONE (tested)                                    |
| Concurrency: exactly-once claim, failure retry, stale-claim guard | DONE (tested)                                    |
| Response storage excludes headers/one-time secrets                | DONE (tested: no `Set-Cookie`/credential replay) |
| Transactional claim (`claimInTransaction`)                        | DONE (tested commit + rollback)                  |
| Route integration (operation scope)                               | **NEEDS APPROVAL** — N-DATA-01c                  |
| Retention window (24h infrastructure default)                     | **NEEDS APPROVAL** — N-DATA-01c                  |
| RQ-09 Review Queue specifics                                      | **BLOCKED** — M5, separate decision              |

Known limitation left to that approval: stored replay bodies are not
size-capped. Capping interacts with replay semantics (what to return for
an oversized body), so it must be decided with the operation scope; it is
not invented here.
