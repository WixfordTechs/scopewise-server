# Notification delivery & transactional outbox (M2-T07 / M2-T08)

Status: **implemented infrastructure + approved lifecycle mail.
M2-T07 is NOT done** — retention policy, push activation and any new
customer notice remain pending owner decisions (staff read state and the
four staff producers were approved and built on 2026-12-16, §3). This document says exactly what runs
today and what must not be improvised.

## 1. Architecture

```
business transaction (withTransaction)
  ├─ business writes + audit row
  └─ outboxService.enqueue(..., { session })      ← same transaction
                     │
                     ▼  outbox_events (pending)
lease scheduler ──► outbox-delivery job (30s tick, 120s lease)
                     │  release stuck → claim batch → handler(doc)
                     ▼
              handler re-reads MongoDB, verifies hash/expiry,
              unseals secret, renders template, Mailer.send()
                     │
                     ▼  markDelivered | markFailed (retry/backoff/dead-letter)
```

- **Model** `src/shared/outbox/outbox.model.ts` (`outbox_events`):
  `pending → processing → delivered | failed`; unique `eventId`; unique
  sparse `dedupeKey` (one logical delivery enqueues once);
  `attempts`/`nextAttemptAt` backoff state; `claimedBy`/`claimedAt` lease.
- **Service** `src/shared/outbox/outbox.service.ts`: transactional
  `enqueue(session)`, atomic conditional `claimBatch` (one
  conditional `findOneAndUpdate` per event, hard ceiling
  `outbox_claim_batch_max = 100`, no unbounded candidate pre-load),
  ownership-checked `markDelivered(id, workerId)` / `markFailed` (both
  fence on `status: processing` + `claimedBy`, and `markFailed` also
  checks the claimed timestamp, so a stale worker cannot acknowledge or
  overwrite a newer lease), `releaseClaim` (no attempt consumed),
  `releaseStuck` (crashed attempt counted, dead-letters at the ceiling,
  batch ≤ 200). Backoff 1m→5m→30m→2h→12h and ceiling 5 are the
  pre-existing infrastructure defaults — **unchanged** pending X-NOT-01.
  All handler errors are retryable until the attempt ceiling; the
  terminal `failed` row (dead-letter) is the permanent-failure state
  (no early permanent-error classification was invented).
- **Worker** `src/shared/outbox/outbox.worker.ts` (`outbox-delivery`, 30s,
  lease 120s) on the Mongo-lease scheduler. Runs **only** on the lease
  holder, so exactly one process polls per deployment. Each tick claims at
  most 20 rows (strict max; clamp 100 at the service boundary). Every
  handler invocation has a 30s per-event timeout (`outbox_delivery_timeout_ms`,
  below the 120s scheduler lease) and receives an `AbortSignal` that fires
  on timeout, scheduler shutdown or lease loss, so one slow event cannot
  block the worker indefinitely. On shutdown/abort the worker releases
  unacknowledged claims back to `pending` without consuming an attempt
  (the next tick resumes); a completed delivery is still acknowledged if
  the handler resolved. Unhandled types stay `pending`, are logged +
  counted (`no_handler`), and never consume attempts or fake-deliver.
  Scheduler-level tick retries are scheduler policy; per-event retry
  ownership is the worker's.
- **Observability** (audited and corrected in M2-T10):
  - `outbox_deliveries_total{type,outcome}` with the bounded outcome enum
    `delivered|retry|dead_letter|no_handler|superseded|aborted` (`retry` is
    a retryable failure, `dead_letter` is the permanent failure at the
    ceiling, `aborted` is a shutdown release without an attempt). `type`
    comes from the handler registry / stored event type; no payload,
    recipient or error text is ever a label.
  - `outbox_delivery_attempts_total{type}` counts handler invocations;
    `outbox_delivery_duration_seconds{outcome}` records latency with the
    bounded outcome label only; `outbox_active_leases` and
    `outbox_lease_recoveries_total` are label-free gauges/counters for
    in-flight claims and expired-lease recovery.
  - `outbox_pending{type}` for **registered** types only, plus
    `outbox_pending_unhandled` (no `type` label) for rows whose type has no
    handler. The unhandled backlog is therefore visible without opening a
    cardinality hole; a type that loses its handler has its series removed.
  - Counting rules: an outcome is counted **only when the state transition
    was persisted**. If the claim was lost before `markDelivered` /
    `markFailed` matched a row, the worker emits `superseded` — never
    `delivered` or `retry`. A stuck-lease release that crosses the attempt
    ceiling emits `dead_letter` from the release itself. `no_handler` is
    counted only when the processing→pending claim release was recorded,
    and is a scan signal, not a delivery.
  - Dead-letter logs `outbox event dead-lettered`; `lastError` stays on the
    row (truncated to 500 chars) and is never a metric label.

Delivery is **at-least-once**: a crash after handler success but before
the delivered-mark redelivers (not exactly-once external delivery), so a
duplicate external send is possible after a mid-delivery crash. Every
handler's internal side effect is idempotent: mail handlers re-verify the
token/code row (a spent/expired row stops redelivery from re-sending),
staff creation is keyed by `sourceEventId`, and retries keep the same
stable `eventId`/`dedupeKey`.

## 2. Approved handlers (registered at boot)

`src/modules/notifications/mail-handlers.ts`, registered by
`registerMailHandlers()` in `server.ts` before scheduler start. These are
**only** the already-approved account-lifecycle emails — no new trigger,
audience, channel or content was invented. Payloads carry ids/dedupe keys
plus, where the email itself carries a secret, that secret
AES-256-GCM-sealed (`STAFF_2FA_ENCRYPTION_KEY`, dev fallback in
non-production). **Plaintext OTPs/tokens/links never enter payloads,
logs or metrics.**

| Event type                         | Trigger (existing)                          | Audience                           | Re-verification at delivery                    |
| ---------------------------------- | ------------------------------------------- | ---------------------------------- | ---------------------------------------------- |
| `user.verification_code.requested` | sign-up / resend (UA-06)                    | pending customer                   | user pending + hashed code matches + unexpired |
| `user.already_registered_notice`   | sign-up with known active email (UA-10)     | existing customer                  | user exists, not pending/deleted               |
| `user.google_activated`            | Google takeover of pending sign-up (UA-13a) | customer                           | user active                                    |
| `user.password_reset.requested`    | forgot password (UA-07/UA-14)               | customer                           | `password_reset` token hash usable + unexpired |
| `user.data_export.requested`       | data export request (DS-08)                 | customer                           | `data_export` token hash usable + unexpired    |
| `user.deletion_scheduled`          | deletion requested (DS-03)                  | customer                           | user active                                    |
| `user.account_erased_notice`       | erasure job (DS-03)                         | former customer (snapshot address) | payload snapshot only (row anonymised)         |
| `staff.invite.requested`           | staff invitation (SA staff-auth)            | invited staff                      | `invite` token hash usable + unexpired         |
| `staff.password_reset.requested`   | staff forgot password                       | staff                              | `password_reset` token hash usable + unexpired |

Enqueue wiring: `UserAuthService.signUp/resendCode`,
`UserPasswordService.requestReset`, `UserGoogleAuthService`
(takeover), `UserDataService.requestDeletion/requestExport/erase`
enqueue **inside** the business transaction with stable dedupe keys.
Staff invitation/reset still send **directly** after their transactions
(their `emailDelivered` response is a synchronous contract); their
handlers are registered for symmetry but no producer enqueues them yet —
converting them needs an API-semantics decision first. Two non-
transactional producers (already-registered, resend) enqueue without a
session and fall back to the legacy direct mailer on enqueue failure;
transactional producers never call the mailer inside the transaction
callback (driver retries would duplicate external effects).

### Email semantics (M2-T08 evidence)

`Mailer.send()` returns `MailSubmission { accepted: true }` = SMTP 250
submission acceptance **for at least one recipient** only. It is **not**
mailbox delivery and proves nothing about bounces. Handlers throw on
submission failure/non-acceptance/disablement; the worker retries;
**Mailer has no retry loop** (the outbox owns retry/backoff/ceiling).

Failure classification — three distinct outcomes on the existing error
contract (`ServiceUnavailableError`, code `SERVICE_UNAVAILABLE`):

| Outcome                                 | Message                                               | Persisted effect                                                          |
| --------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------- |
| Transport not configured                | `Email submission is not configured`                  | handler throws → row stays `pending` (attempt counted), never `delivered` |
| Submission failed (connect/auth/socket) | `Email submission failed` (original error as `cause`) | retry per outbox backoff                                                  |
| Provider rejected every recipient       | `Email submission rejected by provider`               | retry; **not** a success                                                  |

A per-recipient rejection is the important case: nodemailer _resolves_
when the server accepts the message for zero recipients (e.g. `550` on
the only address). That is now detected from `info.accepted` /
`info.rejected` and throws, so the outbox cannot record a delivery for
something that was never queued. A partial rejection (≥1 accepted)
still counts as accepted, matching SMTP semantics.

Logging and privacy: delivery records carry the provider `messageId` and
recipient **counts** only — never the address, subject/body, one-time
code, reset/export token, sealed payload or SMTP settings. The boot-time
`verify()` remains non-blocking (a slow or broken mail host cannot delay
readiness); a configured-but-unreachable transport logs
`smtp connection could not be verified` while the app keeps serving and
every send fails honestly as above.

Configuration: the SMTP group is optional and all-or-nothing; boot
rejects a partial group and rejects `SMTP_PORT=465` with
`SMTP_SECURE=false` (plaintext against an implicit-TLS port).

Hard-bounce/provider-webhook handling stays deferred until a provider and
webhook requirements are approved (§4).

## 3. Staff in-app feed (X-NOT-01, N-NOT-02)

The only staff channel is the in-app bell (X-NOT-01). Every route is session-scoped: `recipientId`
is the caller, so one staff member can neither read nor change another's rows. A row that is not
the caller's answers `404`, exactly like one that does not exist.

| Route                                        | Behaviour                                                                                                                  |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/staff/notifications`            | Newest first, opaque cursor (`createdAt`, `_id`, N-DATA-02), `meta.hasNext`; `unreadCount` is a true count over the inbox. |
| `PATCH /api/v1/staff/notifications/:id/read` | Marks one row read. The first write wins; a repeat changes nothing. Returns the new `unreadCount`.                         |
| `POST /api/v1/staff/notifications/read-all`  | Marks only the caller's unread rows read; returns how many moved (`0` on a repeat).                                        |

Read state is not a privileged change (it touches only the caller's own bell), so the two writes
declare `audit: none` with that reason in the endpoint registry. `available`/`milestone`/`reason`
stay in the response for contract stability (additive-only rules) and are now always
`true`/`null`/`null`.

### Producers (N-NOT-02, approved 2026-12-16)

A producer runs **inside the business transaction** (`StaffNotificationProducer`, one method per
event, each taking the caller's `session`), so a notification exists if and only if the change
committed. Text is built from ids, references and role names only — never a customer's name, free
text or contact detail, because a bell row can be read by staff who may not hold the permission to
see that record.

| Event                                           | Recipient                                 | Written by                       |
| ----------------------------------------------- | ----------------------------------------- | -------------------------------- |
| Review assigned to someone other than the actor | the new owner                             | `ReviewService` (create, assign) |
| Agency application submitted or resubmitted     | every active staff member who holds `vet` | `VerificationApplicationService` |
| Staff role changed                              | that staff member                         | `StaffManagementService`         |
| Staff suspended / reactivated                   | that staff member                         | `StaffManagementService`         |

`sourceEventId` is set only where the key is deterministic (review id + version, application id +
version + recipient); it makes a duplicate impossible rather than relying on the transaction alone.
Retention is not decided, so nothing expires a row.

`NotificationsService.createNotification()` remains the outbox-side, outside-a-transaction seam:
redelivery of one `sourceEventId` returns the existing row.

## 4. Explicitly NOT implemented (pending decisions)

| Behavior                                                       | Owning decision                | Why blocked                                                                                                                |
| -------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Staff notification triggers beyond the four in §3              | N-NOT-02 (extend the list)     | Each new event needs an owner-approved recipient and copy; the producer class is the one place to add it                   |
| Push delivery (FCM)                                            | X-NOT-01 / channel approval    | `PushService`/`DeviceToken` exist but no channel/audience approval; handlers stay **disabled**, nothing is sent            |
| Customer in-app notifications                                  | X-NOT-01                       | Explicitly out of scope without approval                                                                                   |
| New customer security emails (e.g. password-changed notices)   | owner approval                 | UA-21-style OTP approval does not extend to unrelated triggers                                                             |
| Marketing / product-update mail                                | X-NOT-01 + preference defaults | `preferences.notifications.{productUpdates,marketing}` fields exist with **no defaults**; inventing defaults is prohibited |
| WhatsApp / SMS                                                 | channel approval               | No provider/consent policy                                                                                                 |
| Bounce webhooks / delivery receipts                            | provider selection             | Requires provider + webhook requirements                                                                                   |
| Retention periods (delivered/failed rows, staff notifications) | X-NOT-01                       | No retention policy approved; rows are kept queryable                                                                      |

## 5. Operations

- **Backlog/dead-letter**: run `pnpm outbox:status` for a read-only snapshot
  (backlog by type, unhandled pending, dead letters, sanitised last errors —
  see operations runbook §6), or watch `outbox_pending{type}`,
  `outbox_pending_unhandled`, `outbox_deliveries_total{outcome="dead_letter"}`
  and `outbox_deliveries_total{outcome="superseded"}` (a non-zero
  `superseded` rate means claims are being lost — check for duplicate
  workers or slow DB writes, not a delivery failure); dead-lettered rows
  keep `lastError` and stay queryable in `outbox_events`. Fix the cause,
  then requeue by setting `status="pending", attempts=0,
nextAttemptAt=now` (no automated replay UI exists — do not invent one
  without approval).
- **Worker crash recovery**: claimed rows older than 10 minutes are
  released in batches of ≤ 200, the crashed attempt counted, and delivery
  resumes on a later tick (`outbox_lease_recoveries_total` increments).
  Verified in `outbox-delivery.db.test.ts` and
  `outbox-reliability.db.test.ts` (crash before delivery, crash after side
  effect before acknowledgement, expired lease recovery, stale-worker
  fencing, concurrent claim, timeout, shutdown/abort and batch bounds).
- **Scheduler/lease ownership**: the shared scheduler acquires atomic
  Mongo leases, renews only live leases, aborts runs on lease loss or
  renewal failure, enforces a 15-minute default per-job timeout and a
  bounded shutdown (30s default), and propagates AbortSignal so a hung
  outbox tick cannot block shutdown. Completed in-flight ticks are awaited;
  rows whose handler was aborted are released back to `pending` without
  consuming an attempt, while a crashed process's claimed rows become
  stuck-release candidates (see Operations runbook §3).
- **Health**: `dependencies.notifications` is `healthy` only when the
  scheduler is started **and** the `outbox-delivery` job is registered;
  otherwise `not_configured`. It never blocks readiness.
- **Tests** (evidence): `tests/db/outbox.db.test.ts` (atomicity, dedupe,
  claim exclusivity, retry ceiling), `tests/db/outbox-reliability.db.test.ts`
  (failure injection: crash after claim, crash after side effect before
  acknowledgement with idempotent internal effect, stale-worker fencing,
  single-event concurrent claim, oversized claim clamp, bounded backlog
  batches, slow-handler timeout, shutdown during active delivery,
  AbortSignal during a batch, terminal dead-letter), and
  `tests/db/outbox-delivery.db.test.ts` (stuck release + dead-letter,
  no-handler, retry-then-deliver, concurrent ticks, rollback sends
  nothing, sealed-secret mail paths, SMTP-failure honesty, staff unread
  count/idempotency/isolation); `tests/unit/mail-handlers.test.ts`
  (sealing, fail-closed, approval boundary); `tests/unit/outbox-schedule.test.ts`
  (backoff/ceiling/batch/timeout bounds); and — M2-T10 metric audit +
  reliability — `tests/db/outbox-metrics.db.test.ts` (one increment per
  recorded outcome, retry vs dead-letter separation, `superseded` on a
  lost claim, stuck-lease dead-letter counted, bounded pending gauges,
  active leases/attempts/lease-recovery/latency, no recipient or
  credential values in any outbox metric).

## 6. M2-T07 / M2-T08 evidence summary

- **M2-T07 — partially complete.** Done: existing transactional outbox
  connected to approved lifecycle mail; worker hardening (ownership-
  checked marks, stuck-attempt counting, no-handler release, metrics);
  staff feed unread-count fix + idempotent creation seam; DB integration
  tests; staff read state and the four N-NOT-02 producers (2026-12-16).
  Remaining for DONE: retention policy, push channel approval,
  bounce/provider decisions. Do not mark T07 DONE on this work.
- **M2-T08 — IN PROGRESS.** Done and tested (provider-independent):
  honest submission semantics including **full-recipient-rejection =
  failure** (no false `delivered`), distinct unconfigured/failed/rejected
  classification on the existing error contract, non-blocking boot
  verification, recipient-free delivery logs, SMTP group + port/TLS
  coherence validation, sealed-secret and expired/consumed-credential
  refusal, and delivery state that cannot be overwritten by a worker that
  lost its claim. Evidence: `mailer.test.ts`, `mail-handlers.test.ts`,
  `staff-mail.test.ts`, `env-schema.test.ts`,
  `outbox-delivery.db.test.ts` (unconfigured transport, submission
  failure, rejected-recipient retry, log privacy, no false delivery).
  **Remaining for DONE:** provider selection/approval, provider-side
  bounce & complaint webhooks with signature verification and event
  semantics, suppression policy. No real external delivery has been
  performed: all transports in tests are deterministic fakes, so none of
  this evidence proves mailbox delivery.
