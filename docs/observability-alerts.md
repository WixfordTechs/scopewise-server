# Observability alert specification (M2-T10)

Provider-neutral specification over metrics that **actually exist** in this
codebase. No vendor is selected and no alert is deployed here: X-OPS-01
(hosting topology, environments, residency) is still OPEN, so deployment of
any alerting/evaluation stack waits for that decision (M16-T12). Thresholds
marked _provisional_ must be calibrated against real traffic before paging
anyone.

## Signals in use

| Signal                                                   | Source                                                            | Labels                                                                                                                   |
| -------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `http_requests_total{method,route,status_code}`          | `MetricsMiddleware`                                               | status class via `status_code`                                                                                           |
| `http_request_duration_seconds{method,route}`            | `MetricsMiddleware`                                               | histogram                                                                                                                |
| `auth_failures_total{audience,reason}`                   | staff/user authenticate + permission + BFF guard + login services | `audience=staff\|user`, `reason=missing_token\|invalid_token\|forbidden\|bff_auth\|invalid_credentials\|unavailable`     |
| `job_runs_total{job,status}`                             | `JobScheduler.record`                                             | `status=success\|failure`                                                                                                |
| `job_duration_seconds{job}`                              | `JobScheduler.record`                                             | histogram                                                                                                                |
| `job_last_success_timestamp_seconds{job}`                | `JobScheduler.record`                                             | gauge                                                                                                                    |
| `job_retries_total{job}`                                 | `JobScheduler.runWithRetries`                                     | retry attempts beyond the first                                                                                          |
| `job_lease_lost_total{job}`                              | heartbeat renewal / release                                       | lease losses                                                                                                             |
| `job_active`                                             | `JobScheduler`                                                    | gauge, label-free active job executions                                                                                  |
| `job_lease_acquisitions_total{job,outcome}`              | `JobScheduler` lease acquire                                      | `outcome=acquired\|recovered\|contended\|error`                                                                          |
| `job_lease_renewals_total{job,outcome}`                  | `JobScheduler` heartbeat renew                                    | `outcome=success\|lost\|failure`                                                                                         |
| `job_aborts_total{job,reason}`                           | `JobScheduler` run abort                                          | `reason=shutdown\|lease_lost\|lease_renewal_failed\|timeout`                                                             |
| `job_timeouts_total{job}`                                | `JobScheduler` timeout                                            | configured job timeout terminations                                                                                      |
| `job_scheduler_shutdowns_total{outcome}`                 | `JobScheduler.stop`                                               | `outcome=clean\|timed_out`                                                                                               |
| `outbox_deliveries_total{type,outcome}`                  | outbox worker persisted outcomes                                  | `type` closed handler registry; `outcome` closed enum (`delivered\|retry\|dead_letter\|no_handler\|superseded\|aborted`) |
| `outbox_delivery_attempts_total{type}`                   | outbox worker handler invocation                                  | closed handler registry                                                                                                  |
| `outbox_delivery_duration_seconds{outcome}`              | outbox worker handler latency                                     | closed outcome enum                                                                                                      |
| `outbox_pending{type}` / `outbox_pending_unhandled`      | outbox worker gauge refresh                                       | registered types only; unhandled label-free                                                                              |
| `outbox_active_leases` / `outbox_lease_recoveries_total` | outbox worker                                                     | label-free                                                                                                               |

No metric carries email, user/staff id, IP, session id, token, amount or
account identifiers — by construction (closed label enums).

## Alerts

### A1. Authentication failure spike

- **Signal:** `auth_failures_total` rate, split by `audience`/`reason`.
- **Condition (provisional):** `invalid_credentials` or `bff_auth` rate above
  the calibrated baseline for 5 minutes; or any sustained `unavailable`
  (BFF secret missing = misconfiguration, not traffic).
- **Severity:** warning (credential stuffing / BFF misroute); `unavailable`
  is critical — staff/customer auth is down by configuration.
- **Window:** 5m evaluation, 15m repeat notification.
- **Meaning:** attack, credential-stuffing, or a broken BFF secret/header.
- **Investigate:** compare `bff_auth` vs `invalid_credentials` (header problem
  vs credential problem); check `audit_events` `login_failed` counts; check
  recent secret rotation (staff/user BFF secrets are per-environment).

### A2. Authorization denial anomaly

- **Signal:** `auth_failures_total{reason="forbidden"}` rate.
- **Condition (provisional):** sustained non-zero rate above baseline.
- **Severity:** warning.
- **Window:** 10m.
- **Meaning:** usually a client/role change or a regression in permission
  wiring — not an attack by itself.
- **Investigate:** which route (join with `http_requests_total{status_code="403"}`),
  which role, and whether SA-16 matrix changed.

### A3. Token rejection spike

- **Signal:** `auth_failures_total{reason="invalid_token"|"missing_token"}`.
- **Condition (provisional):** sharp increase vs baseline.
- **Severity:** warning.
- **Meaning:** session-store problem, clock skew (absolute/idle expiry), or a
  client sending stale tokens after a deploy.
- **Investigate:** session collection health; deploy timeline; whether the
  increase is one route (client bug) or all routes (store problem).

### A4. Job failure / retry storm

- **Signal:** `increase(job_runs_total{status="failure"}[5m])` and
  `increase(job_retries_total[5m])`.
- **Condition (provisional):** failure in ≥2 consecutive evaluations, or
  retries consistently > 0 for a job that normally succeeds first try.
- **Severity:** warning; critical if the job is `user_erasure` or
  `staff_invite_expiry` past its expected interval.
- **Window:** 5m.
- **Meaning:** downstream dependency (DB/SMTP) failing, or a poisoned job
  payload retrying every tick.
- **Investigate:** scheduler logs (`job failed`, backoff `delay`); the job's
  last error in `job_runs` lease records; downstream health.

### A5. Scheduler lease loss

- **Signal:** `increase(job_lease_lost_total[5m]) > 0`.
- **Condition:** any lease loss.
- **Severity:** warning (single) / critical (repeated for the same job).
- **Window:** 5m.
- **Meaning:** another process took the lease (rolling deploy, duplicate
  instance) or the DB is slow enough that heartbeat renewal misses.
- **Investigate:** how many app instances are running; `job_leases`
  owner/expiry values; DB latency. A single loss during a deploy is expected.

### A6. Job lag / stale success

- **Signal:** `time() - job_last_success_timestamp_seconds{job}` vs the job's
  `intervalMs`.
- **Condition (provisional):** age > 3× interval for 10 minutes.
- **Severity:** warning; critical past 10× interval.
- **Window:** 10m (5m for minute-scale jobs).
- **Meaning:** scheduler stopped, lease held hostage, or the job keeps
  failing (see A4).
- **Investigate:** scheduler start logs; `job_runs_total` for the job;
  whether the job is disabled by env.

### A7. API 5xx spike

- **Signal:** `http_requests_total{status_code=~"5.."}` rate / ratio.
- **Condition (provisional):** 5xx ratio above baseline, or any sustained
  absolute rate for 5 minutes.
- **Severity:** critical.
- **Meaning:** server bugs or dependency failure; per-error detail is in the
  structured logs (`Unhandled request error` with stack) — metrics only
  detect, they do not diagnose.
- **Investigate:** error logs grouped by `code`; most frequent `route` label;
  recent deploys.

### A8. Scheduler lease churn

- **Signal:** `increase(job_lease_failures_total{operation="acquire"}[5m])`,
  `job_lease_recovered_total`, `job_lease_lost_total`.
- **Condition (provisional):** recovered leases or renewal errors rising
  while job success rate is flat; acquisition failures continuously non-zero
  on the _only_ intended leader instance.
- **Severity:** warning.
- **Meaning:** `acquire` failures on non-leader instances are normal in a
  multi-instance deployment (every tick is a no-op there). Treat as a
  problem only when combined with stale `job_last_success_timestamp_seconds`,
  or when `renew` errors / `recovered` keep climbing (DB latency, crash
  loop, overlapping deploys).
- **Investigate:** `job_leases` owner/expiry, instance count, DB latency;
  recovery means the previous owner died mid-run — correlate with restart
  logs.

### A9. Outbox backlog and unhandled events

- **Signal:** `outbox_pending{type}` growth, `outbox_pending_unhandled > 0`,
  `increase(outbox_deliveries_total{outcome="dead_letter"}[15m])`, and
  `outcome="superseded"`.
- **Condition (provisional):** any sustained `outbox_pending_unhandled`
  (nobody can ever deliver it until a handler is registered), `dead_letter`
  increasing, or `pending` not draining for several ticks.
- **Severity:** warning; `dead_letter` for lifecycle mail (verification,
  password reset) is critical in effect because the user cannot complete
  the flow.
- **Meaning:** SMTP/provider failure, a missing handler registration, a
  poisoned payload retrying to the ceiling, or lost claims (`superseded`
  means another worker reclaimed the row — check for duplicate workers).
- **Investigate:** `outbox_deliveries_total` by `type`/`outcome`, worker
  logs (`outbox delivery attempt failed`, `dead-lettered`), row
  `lastError`; follow [`notifications-outbox.md`](./notifications-outbox.md)
  §5 for manual requeue.

## Error tracking — status and future integration

- **Today:** centralized internal boundary only — `ErrorNormalizer` +
  `ErrorMiddleware` (full stack/cause logged for unexpected errors, terse
  for expected 4xx) and process fatal handlers in `server.ts`. Nothing is
  transmitted to a third party.
- **Blocked on:** X-OPS-01 (hosting/processor/residency decision) plus an
  explicit vendor approval. Do not install Sentry/Datadog/etc. before that.
- **Future integration point (when approved):** `src/shared/errors/error-reporter.ts`
  exposes a provider-neutral `setErrorReporter` hook. `ErrorMiddleware` calls it
  for `normalized.isUnexpected` with bounded fields only: `code`, `statusCode`,
  `requestId`, HTTP method, matched route pattern (never the raw URL/query),
  environment and timestamp. No exception message, stack, cookie, token or
  request body is passed to the hook; the default reporter is a no-op and a
  failing reporter cannot change the HTTP response. Register one vendor adapter
  when approved, applying the same redaction rules as the logger. Aggregation
  and grouping belong to the vendor; this codebase must not grow a second error path.

## Implementation evidence (M2-T10)

Status is limited to what code and tests in this repository demonstrate.
The independent engineering work below is complete; **M2-T10 itself is still
not DONE**, because alert delivery/evaluation (X-OPS-01 → M16-T12), money
metrics (M14) and threshold calibration (no production traffic, no staging)
remain blocked on decisions this sprint did not make.

| Area                                                                                                           | Status                                                                                                                                                                      | Evidence                                                                    |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| HTTP metrics + route-pattern labels                                                                            | Implemented, tested                                                                                                                                                         | `MetricsMiddleware`, `observability.test.ts`                                |
| Auth failure counter (closed `audience`/`reason` enums)                                                        | Implemented, tested                                                                                                                                                         | `observability-auth.db.test.ts`                                             |
| Auth failure structured logs (bounded, redacted, rate-limited)                                                 | Implemented, tested                                                                                                                                                         | `auth-failure-observability.test.ts`, `observability-auth.db.test.ts`       |
| Job success/failure, duration, last-success                                                                    | Implemented, tested                                                                                                                                                         | `observability-scheduler.db.test.ts`                                        |
| Job retry counting                                                                                             | Implemented, tested                                                                                                                                                         | `observability-scheduler.db.test.ts`                                        |
| Lease loss (renewal false / release lost)                                                                      | Implemented, tested                                                                                                                                                         | `observability-scheduler.db.test.ts`, `job-scheduler.db.test.ts`            |
| Lease acquisition/renewal/release failures, lease recovery, startup/shutdown logs, unexpected-termination logs | Implemented, tested                                                                                                                                                         | `observability-lease.db.test.ts`                                            |
| Job active gauge, lease acquisition/renewal outcomes, abort/timeout reasons, shutdown outcomes                 | Implemented, tested (2026-12-21 scheduler reliability hardening)                                                                                                            | `scheduler-reliability.db.test.ts`, `observability-lease.db.test.ts`        |
| Outbox delivery/pending/lease/attempt/latency metrics + outcome correctness                                    | Implemented, tested (M2-T10 audit fixed superseded/lost-claim and stuck-dead-letter counting; 2026-12-21 added active leases, attempt, lease-recovery and duration metrics) | `outbox-metrics.db.test.ts`, `outbox-reliability.db.test.ts`                |
| Deep log redaction (nested, arrays, Errors, headers, URLs)                                                     | Implemented, tested                                                                                                                                                         | `redaction.test.ts`, `logger-redaction.test.ts`, `logging-and-redaction.md` |
| Alert **delivery** / evaluation stack                                                                          | **Blocked**                                                                                                                                                                 | X-OPS-01 (hosting) → M16-T12                                                |
| Threshold calibration against real traffic                                                                     | **Blocked**                                                                                                                                                                 | no production traffic; no staging (X-OPS-01)                                |
| Error tracking vendor hook                                                                                     | **Blocked**                                                                                                                                                                 | X-OPS-01 + explicit vendor approval                                         |
| Money-event metrics                                                                                            | **Blocked**                                                                                                                                                                 | M14: no money-moving service exists yet                                     |

## Money-event metrics — pending (no instrumentation yet)

No money-moving domain service exists: `src/shared/money/` provides only the
approved representation primitives (X-FIN-04), and there is no ledger,
payment intent, payout or release flow to instrument. Fabricating counters
that always read zero would be misleading, so **no money metric is emitted
now**. Dependency: M14 (X-FIN-01…05, N-FIN-01…05). When a real flow lands,
instrument at the service boundary with a closed `event` label
(e.g. `funded|released|payout_requested`) — never amounts or account ids.

## Calibration note

All thresholds above are provisional because no production traffic baseline
exists yet. Calibrate from at least one week of `/metrics` scrapes
(rate-of-change over 5m/15m windows) before enabling paging severities;
keep `unavailable` (auth misconfiguration) and A5 first-occurrence as the
only candidate "page immediately" conditions.
