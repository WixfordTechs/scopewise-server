# Notification delivery & transactional outbox (M2-T07 / M2-T08)

Status: **implemented infrastructure + approved lifecycle mail.
M2-T07 is NOT done** — channel/retention/preference policy (X-NOT-01),
staff read-state mutation, push activation and any new customer notice
remain pending owner decisions. This document says exactly what runs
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
  `enqueue(session)`, atomic conditional `claimBatch`, ownership-checked
  `markDelivered`/`markFailed` (no-op if another worker owns the row),
  `releaseClaim` (no attempt consumed), `releaseStuck` (crashed attempt
  counted, dead-letters at the ceiling). Backoff 1m→5m→30m→2h→12h and
  ceiling 5 are the pre-existing infrastructure defaults — **unchanged**
  pending X-NOT-01.
- **Worker** `src/shared/outbox/outbox.worker.ts` (`outbox-delivery`, 30s,
  lease 120s) on the Mongo-lease scheduler. Runs **only** on the lease
  holder, so exactly one process polls per deployment. Unhandled types
  stay `pending`, are logged + counted (`no_handler`), and never consume
  attempts or fake-deliver. Scheduler-level tick retries are scheduler
  policy; per-event retry ownership is the worker's.
- **Observability** (audited and corrected in M2-T10):
  - `outbox_deliveries_total{type,outcome}` with the bounded outcome enum
    `delivered|retry|dead_letter|no_handler|superseded`. `type` comes from
    the handler registry / stored event type; no payload, recipient or
    error text is ever a label.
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
the delivered-mark redelivers. Every handler is idempotent:
mail handlers re-verify the token/code row (a spent/expired row stops
redelivery from re-sending), staff creation is keyed by `sourceEventId`.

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

## 3. Staff in-app feed

`GET /api/v1/staff/notifications` (session-scoped, `recipientId` =
caller — cross-staff leakage impossible by construction):

- `unreadCount` is a true count query over the whole inbox (fixed from
  page-derived count).
- `NotificationsService.createNotification()` is idempotent per
  `sourceEventId` (unique sparse index) for future outbox producers.
- **No mark-read / mark-all-read endpoint exists.** Read-state mutation
  has no approval record (staff preferences expose only
  `sessionIdleMinutes`; there is no notification-preference model), so
  it is deliberately not implemented. Add it only with an owner decision.

No staff notification **trigger** is registered: generating staff
notifications for business events needs X-NOT-01 (which events, which
recipients, copy, retention). The creation seam exists so an approved
trigger lands as one producer + one handler.

## 4. Explicitly NOT implemented (pending decisions)

| Behavior                                                       | Owning decision                | Why blocked                                                                                                                |
| -------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Mark-read / mark-all-read staff endpoints                      | owner approval (new)           | No approved read-state semantics; `readAt` field exists but mutation policy does not                                       |
| Staff notification triggers (any business event)               | X-NOT-01                       | Audience/recipients/copy/retention undecided                                                                               |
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
  released, the crashed attempt counted, and delivery resumes on a later
  tick (verified in `outbox-delivery.db.test.ts`).
- **Scheduler/lease ownership** is unchanged (see Operations runbook §3);
  graceful shutdown stops the scheduler and awaits in-flight ticks, so
  claimed rows are either finished or become stuck-release candidates.
- **Health**: `dependencies.notifications` is `healthy` only when the
  scheduler is started **and** the `outbox-delivery` job is registered;
  otherwise `not_configured`. It never blocks readiness.
- **Tests** (evidence): `tests/db/outbox.db.test.ts` (atomicity, dedupe,
  claim exclusivity, retry ceiling) and
  `tests/db/outbox-delivery.db.test.ts` (stuck release + dead-letter,
  no-handler, retry-then-deliver, concurrent ticks, rollback sends
  nothing, sealed-secret mail paths, SMTP-failure honesty, staff unread
  count/idempotency/isolation); `tests/unit/mail-handlers.test.ts`
  (sealing, fail-closed, approval boundary); and — M2-T10 metric audit —
  `tests/db/outbox-metrics.db.test.ts` (one increment per recorded
  outcome, retry vs dead-letter separation, `superseded` on a lost claim,
  stuck-lease dead-letter counted, bounded pending gauges, no recipient or
  credential values in any outbox metric).

## 6. M2-T07 / M2-T08 evidence summary

- **M2-T07 — partially complete.** Done: existing transactional outbox
  connected to approved lifecycle mail; worker hardening (ownership-
  checked marks, stuck-attempt counting, no-handler release, metrics);
  staff feed unread-count fix + idempotent creation seam; DB integration
  tests. Remaining for DONE: X-NOT-01 channel/preference/retention
  policy, staff trigger policy, staff read-state approval, push channel
  approval, bounce/provider decisions. Do not mark T07 DONE on this work.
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
