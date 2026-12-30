# Operations runbook (M2-T13)

Verified behavior only. Every procedure below maps to code that exists and
tests that run (`pnpm verify`, `pnpm test:db`). Anything that needs hosting,
an external monitoring vendor, backups or an outbox is marked **pending
approval** — no RPO/RTO, dashboard URL or alert destination is invented here.

Companion documents: [`mongodb-production-setup.md`](./mongodb-production-setup.md)
(deploy users, index sync), [`observability-alerts.md`](./observability-alerts.md)
(alert conditions, severity, calibration),
[`logging-and-redaction.md`](./logging-and-redaction.md) (what may be logged),
[`memory-management-audit.md`](./memory-management-audit.md) (memory limits, measurements, remaining risks),
[`memory-hardening-follow-up.md`](./memory-hardening-follow-up.md) (upload concurrency gate, real Chromium stress test, DB growth review),
[`local-development.md`](./local-development.md) (local boot/smoke),
[`hosting-and-proxies.md`](./hosting-and-proxies.md) (proxy facts).

## 1. Service health

| Endpoint                                  | Question                       | Touches DB?                                 | 200 condition                                                                                                   |
| ----------------------------------------- | ------------------------------ | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `GET /health/live`                        | Is the process alive?          | Never                                       | always while running (even during a DB outage or shutdown drain)                                                |
| `GET /health/ready` (alias `GET /health`) | Can this instance accept work? | Ping on the existing connection, 2s timeout | startup-complete **and** not shutting down **and** scheduler started **and** MongoDB ping up; otherwise **503** |

Readiness body: `status` (`ok`/`degraded`), `database` (`up`/`down`,
backward-compatible), `dependencies` (below), `uptimeSeconds`,
`environment`, `version`. No credentials, hosts, connection strings or
stack traces ever appear.

Dependency statuses: `healthy` · `degraded` · `unavailable` ·
`not_configured`.

- `database` — mandatory. `down` ⇒ readiness 503. `up` only after a real
  `ping` on the existing connection; a connected state without a database
  handle, or a ping that throws, is reported `down` (never a guessed `up`).
- `scheduler` — mandatory after startup (bootstrap order: DB connect →
  register jobs → scheduler start → listen → startup-complete). Reported
  from `JobScheduler.isStarted()`; lease owner/host are never exposed.
- `notifications` — outbox worker (M2-T07): `healthy` only when the
  scheduler is started **and** the `outbox-delivery` job is registered,
  else `not_configured`. It never blocks readiness (optional subsystem).
  Channel/retention policy beyond approved lifecycle mail stays
  X-NOT-01 OPEN — see [`notifications-outbox.md`](./notifications-outbox.md).
- `storage` — object storage (Cloudinary): `not_configured` when credentials
  are absent; otherwise a bounded read-only `ping` returns `healthy` or
  `unavailable`. Never blocks readiness; uploads still fail closed with 503
  when storage is unavailable.
- `malwareScanner` — ClamAV (`clamd`): `healthy` when `zPING` answers `PONG`,
  `not_configured` in production without `CLAMD_*`, `unavailable` when the
  daemon cannot answer. Never blocks readiness; uploads fail closed (503)
  when the scanner is unavailable, and an unscanned file is never marked clean.
- Staging/production deployment and backup guidance:
  [`staging-deployment.md`](./staging-deployment.md) and
  [`backup-and-recovery.md`](./backup-and-recovery.md).

Distinguish the two probes: liveness failing means _restart the process_;
readiness failing means _stop routing new work here, investigate the named
dependency first_.

## 2. Database operations

Connection lifecycle (`src/config/db.ts`): `connectDb()` at boot only
(replica-set topology asserted in production, index gaps refuse start when
`INDEX_CHECK_ON_START` is on — see the production-setup doc);
`disconnectDb()` is idempotent and safe when already disconnected.

Failure symptoms and signals:

| Symptom                              | Signal                                                                                                                                                                                                                                              | Safe action                                                                                                                                        | Recovery evidence                                                                                    |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Readiness 503, `database: "down"`    | `dependencies.database=down` in the probe response; a `readiness ping failed` warning in logs **only** when the connection was established but the ping threw — a disconnected database degrades readiness silently (by design, no per-probe noise) | Check MongoDB reachability/logs first; do **not** restart blindly — the driver retries internally (`retryWrites`/`retryReads`, server selection)   | Probe returns `database: "up"` again on the same process (verified in `health-readiness.db.test.ts`) |
| Boot exits with topology/index error | fatal log at startup                                                                                                                                                                                                                                | Run the deploy step (`pnpm indexes:sync` as deploy user); confirm replica set                                                                      | Clean boot to "Server started", then readiness 200                                                   |
| Transaction errors in logs           | `code` in error logs (`VERSION_CONFLICT`, `PRECONDITION_FAILED`, …)                                                                                                                                                                                 | Read the failing operation's audit trail; transactions roll back atomically (verified in `transaction.db.test.ts`) — no partial writes to clean up | A subsequent valid transaction succeeds                                                              |

Known limitations: readiness ping uses the existing pool connection (no
dedicated health connection — by design); a half-open socket is detected by
the 2s ping timeout rather than instantly. No destructive recovery
procedure is documented or approved here.

## 3. Scheduler operations

Lifecycle: jobs register before `start()` (registration after start and
duplicate names throw); each tick acquires a Mongo lease (`job_leases`),
heartbeats at `leaseMs/3`, retries with exponential backoff + jitter up to
`maxAttempts` (default 3), records the outcome, then releases with
`nextRunAt = finishedAt + intervalMs`. Renewal only succeeds while the
owner still holds a **live** lease (`nextRunAt > now`), so an expired lease
cannot be revived. A job tick is bounded by `job.timeoutMs` (scheduler
default 15 min), and `stop()` aborts in-flight runs, waits for them to
settle, and has a deterministic upper bound (`shutdownTimeoutMs`, default
30s); even a handler that ignores its AbortSignal ends its tick at the
scheduler timeout/abort race so it cannot block shutdown or unrelated jobs.
Handlers receive the scheduler `AbortSignal`; unacknowledged work is
released by the job's own cleanup (e.g. outbox/brief retention) or left to
lease expiry.

Signals (see §5 for names): `job_runs_total{status}`, `job_retries_total`,
`job_lease_lost_total`, `job_lease_failures_total{operation}`,
`job_lease_acquisitions_total{outcome}`,
`job_lease_renewals_total{outcome}`, `job_lease_recovered_total`,
`job_aborts_total{reason}`, `job_timeouts_total`, `job_active`,
`job_scheduler_shutdowns_total{outcome}`,
`job_last_success_timestamp_seconds`, `job_duration_seconds`.

Lifecycle logs (M2-T10): `job scheduler started` (`registered`, `scheduled`,
`disabled`, `pollMs`), `job scheduler stopping`/`stopped` (`inFlight`,
`waitedMs`), `job scheduled`/`job disabled` per job, `recovered expired job
lease from previous owner`, `job lease renewal failed` (renew error),
`job run aborted after lease loss`, `job run aborted by shutdown`. None of
these log the lease owner, job payloads or raw credential values.

Recovery behavior (verified in `job-scheduler.db.test.ts`,
`observability-scheduler.db.test.ts`, `recovery-scheduler-shutdown.db.test.ts`):

- Job throws → retried with backoff → final failure recorded once per run;
  `job_last_success` does **not** advance on failure.
- Lease stolen/lost → heartbeat detects, run aborts, `job_lease_lost_total`
  increments, the run records the bounded reason `aborted: lease lost` and
  logs `job run aborted after lease loss`; readiness is **not** gated on
  lease loss (no approved semantics) — it stays observable, not fatal.
- Renewal **error** (DB/driver throw) → `job_lease_failures_total{operation="renew"}`,
  `job_lease_renewals_total{outcome="failure"}`, `job_aborts_total{reason="lease_renewal_failed"}`,
  and a `job lease renewal failed; aborting run` warning; the run aborts because
  ownership can no longer be proven. It is deliberately _not_ also counted as
  a lease loss, so one incident cannot appear as two signals.
- Renewal lost (lease taken over or already expired) → `job_lease_lost_total`,
  `job_lease_renewals_total{outcome="lost"}`, `job_aborts_total{reason="lease_lost"}`.
- Job execution timeout → the run aborts with `timed out after <ms>ms`,
  `job_timeouts_total` and `job_aborts_total{reason="timeout"}` increment, the
  heartbeat/listener timers are cleared, and the lease is released (status failure).
- Shutdown → `job_aborts_total{reason="shutdown"}`; `stop()` waits up to
  `shutdownTimeoutMs` and records `job_scheduler_shutdowns_total{outcome="clean|timed_out"}`.
- Job active gauge (`job_active`) increments only after lease acquisition and
  decrements in cleanup on success, failure, timeout and abort.
- Contended acquisition (another instance is the leader) →
  `job_lease_failures_total{operation="acquire"}` at `debug` level. This is
  normal on non-leader instances; alert only together with a stale
  `job_last_success_timestamp_seconds` (A8).
- Recovered stale lease (previous owner died, lease expiry passed) →
  `job_lease_recovered_total` and a `recovered expired job lease` warning.
- Shutdown abort → the run records `aborted: scheduler shutdown`; shutdown
  stops admitting new ticks (including a tick whose lease acquisition was in
  flight, releasing that lease without running the job), waits up to
  `shutdownTimeoutMs` for in-flight runs, then logs `job scheduler stopped`
  with `inFlight`/`waitedMs`.
- Process restart → old instance releases (or its lease lapses); a fresh
  scheduler re-acquires and runs the job. Verified end-to-end (instance A
  stops, instance B takes over).
- Duplicate execution: exactly one lease owner runs a job at a time
  (competing-instance test). Interval scheduling only — no cron/wall-clock
  schedules exist yet.

## 4. Graceful shutdown

Sequence (`server.ts`): signal/fatal → `beginShutdown()` (readiness flips
false **first**) → production drain delay → listener close → scheduler
stop (aborts + awaits in-flight) → HTTP close → DB disconnect → SMTP close
→ log flush → exit. Repeated signal forces exit.

Verified: readiness 503 from the moment shutdown begins while liveness
stays 200; `disconnectDb()` and scheduler `stop()` resolve safely even when
the database is already disconnected (`recovery-scheduler-shutdown.db.test.ts`).

Limitation: there is no "reject new work with 503 at the edge" beyond the
readiness probe — in-flight requests follow the existing drain/timeout
behavior. Deployment-level connection draining belongs to X-OPS-01.

## 4a. Memory, buffers and resource limits

Measured limits and the repeatable local measurement procedure live in
[`memory-management-audit.md`](./memory-management-audit.md). Operational summary:

- Node's heap limit is the runtime default unless the deployment sets
  `NODE_OPTIONS=--max-old-space-size=…`; set it only from a measured staging
  steady state with headroom, never to mask a leak.
- Request bodies are bounded globally by `BODY_LIMIT` (`1mb`) and on the
  authenticated upload routes by a route-local raw limit (`15mb`, service check
  `10mb`). Upload bytes are held in memory until the ClamAV scan and Cloudinary
  upload complete; `UPLOAD_CONCURRENCY` (default 4, 1-16) admits at most that many
  upload requests at once and answers excess with `503 SERVICE_UNAVAILABLE` plus
  `Retry-After: 1` before the body is buffered.
- PDF rendering launches one Chromium per request; concurrent browsers are
  capped by `PDF_RENDER_CONCURRENCY` (default 2, 1-8) and a bounded queue answers
  503 when full instead of spawning without bound.
- `process_memory_usage_bytes{kind=...}` on `/metrics` (when enabled) reports
  `heap_used`, `heap_total`, `external`, `array_buffers` and `rss` on each scrape;
  `scripts/memory-benchmark.mjs` samples them under a reproducible workload.
- Upload/PDF concurrency gauges and rejections are bounded-cardinality and
  label-free (plus the registry-wide `service` label): `upload_active_operations`,
  `upload_concurrency_rejections_total`, `pdf_active_renders`,
  `pdf_render_queue_depth`, `pdf_render_queue_rejections_total`.
- Real Chromium PDF rendering stress: `pnpm pdf:stress` (requires
  `CHROMIUM_EXECUTABLE_PATH`; it builds `dist` and runs repeated concurrent real
  renders, queue overflow and forced render failures).
- Background retention: the `brief-retention` job runs every six hours and deletes abandoned draft briefs
  whose DS-11 12-month `purgeAfter` has passed, in bounded transactional batches (scope row, Scope Packs and
  estimate snapshots go with the draft). Submitted briefs are never purged.
- Bengali PDF rendering: the Noto Sans Bengali 3.011 font (SIL OFL 1.1) is
  bundled in the repository and embedded as data-URL `@font-face` rules; the
  renderer waits for it and fails with 503 rather than printing missing glyphs.
  Verify all four templates with `pnpm pdf:bangla -- --clean-fontconfig`; see
  [`pdf-rendering.md`](./pdf-rendering.md). No host Bengali font is required.
- Known product-shape risks (not silently paginated here) are recorded in the
  audit: the CRM board returns every lead, brief list returns every brief for an
  account, and PDF/document responses are base64 JSON. Each needs a product
  decision before changing the contract.

## 5. Observability (actual signals only)

Registry: the single `MetricsRegistry` (`src/middleware/metrics.middleware.ts`);
`/metrics` mounts only when `METRICS_ENABLED` (off by default in
production — scrape over a private network). Alert conditions, severity and
calibration live in [`observability-alerts.md`](./observability-alerts.md).

| Metric                                | Labels                                                                                                                                   | Meaning                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `http_requests_total`                 | `method, route, status_code`                                                                                                             | every request (route is the matched pattern, never raw ids) |
| `http_request_duration_seconds`       | `method, route, status_code`                                                                                                             | latency histogram                                           |
| `http_requests_in_flight`             | `method`                                                                                                                                 | currently processing                                        |
| `process_memory_usage_bytes`          | `kind` (`heap_used`, `heap_total`, `external`, `array_buffers`, `rss`)                                                                   | process memory by kind, refreshed on scrape                 |
| `upload_active_operations`            | none (global `service`)                                                                                                                  | uploads holding an admission slot                           |
| `upload_concurrency_rejections_total` | none (global `service`)                                                                                                                  | uploads rejected at `UPLOAD_CONCURRENCY`                    |
| `pdf_active_renders`                  | none (global `service`)                                                                                                                  | PDF renders holding a Chromium slot                         |
| `pdf_render_queue_depth`              | none (global `service`)                                                                                                                  | PDF renders waiting for a free slot                         |
| `pdf_render_queue_rejections_total`   | none (global `service`)                                                                                                                  | PDF renders rejected by the bounded queue                   |
| `auth_failures_total`                 | `audience` (`staff`\|`user`), `reason` (`missing_token`, `invalid_token`, `forbidden`, `bff_auth`, `invalid_credentials`, `unavailable`) | auth failures; closed enums — never email/user id/IP/token  |
| `job_runs_total`                      | `job, status` (`success`\|`failure`)                                                                                                     | completed job runs                                          |
| `job_duration_seconds`                | `job`                                                                                                                                    | run duration histogram                                      |
| `job_last_success_timestamp_seconds`  | `job`                                                                                                                                    | last success (lag alert input)                              |
| `job_retries_total`                   | `job`                                                                                                                                    | retry attempts beyond the first                             |
| `job_lease_lost_total`                | `job`                                                                                                                                    | heartbeat/release lease losses                              |
| `job_lease_failures_total`            | `job`, `operation` (`acquire`\|`renew`\|`release`)                                                                                       | lease operation failures (renew errors, not renew-false)    |
| `job_lease_recovered_total`           | `job`                                                                                                                                    | stale leases taken over after the previous owner expired    |
| `job_active`                          | none                                                                                                                                     | active job executions in this process                       |
| `job_lease_acquisitions_total`        | `job`, `outcome` (`acquired`\|`recovered`\|`contended`\|`error`)                                                                         | lease acquisition outcomes                                  |
| `job_lease_renewals_total`            | `job`, `outcome` (`success`\|`lost`\|`failure`)                                                                                          | heartbeat lease renewal outcomes                            |
| `job_aborts_total`                    | `job`, `reason` (`shutdown`\|`lease_lost`\|`lease_renewal_failed`\|`timeout`)                                                            | runs aborted by bounded reason                              |
| `job_timeouts_total`                  | `job`                                                                                                                                    | runs terminated by their configured timeout                 |
| `job_scheduler_shutdowns_total`       | `outcome` (`clean`\|`timed_out`)                                                                                                         | scheduler stop outcome                                      |
| `outbox_deliveries_total`             | `type`, `outcome` (`delivered`, `retry`, `dead_letter`, `no_handler`, `superseded`, `aborted`)                                           | recorded outbox transitions only                            |
| `outbox_delivery_attempts_total`      | `type` (registered types only)                                                                                                           | outbox handler invocations (delivery attempts)              |
| `outbox_delivery_duration_seconds`    | `outcome` (bounded closed enum)                                                                                                          | outbox handler latency histogram                            |
| `outbox_pending`                      | `type` (registered types only)                                                                                                           | pending+processing outbox backlog                           |
| `outbox_pending_unhandled`            | none                                                                                                                                     | outbox backlog with no registered handler                   |
| `outbox_active_leases`                | none                                                                                                                                     | rows currently leased by a worker (`status=processing`)     |
| `outbox_lease_recoveries_total`       | none                                                                                                                                     | expired/stuck outbox leases recovered by the worker         |
| `process_uptime_seconds`, `nodejs_*`  | `service`                                                                                                                                | process/runtime (prom-client defaults)                      |

Logs: structured Pino JSON in production (pretty in development). Every
record carries `env`/`pid`; HTTP access logs carry `requestId` and never
bodies or query strings (serializers whitelist method/url/status, and the
query is replaced with `?[REDACTED]` so `?token=` links cannot leak).
Redaction is two-layer: deep key-based redaction on every wrapper record
(nested objects, arrays, `Error` properties, Maps, cycles, binary) plus
pino path redaction for direct `raw` records — covering
authorization/cookie headers, BFF shared secrets, forwarded client IP/UA,
passwords/hashes and token-ish fields (`challengeToken`, `recoveryCodes`,
`verificationCode`, reset/invite tokens). Unexpected errors log full stack
server-side; clients only ever receive the standard envelope. Full rules:
[`logging-and-redaction.md`](./logging-and-redaction.md).

Auth failures emit a bounded record (`audience`, `reason`, `method`, route
pattern, `requestId`) — never email/user id/IP/token — with `warn` capped
per `(audience, reason)` per minute and suppressed counts reported on the
next record. See §R4 and alert A1.

## 6. Outbox inspection (read-only CLI)

`pnpm outbox:status` (`scripts/outbox-status.ts`) prints a snapshot of the
transactional outbox: pending backlog, unhandled backlog, in-flight claims,
dead-letter counts and a bounded list of recent dead-letter records. It is
the executable form of the queries in
[`notifications-outbox.md`](./notifications-outbox.md) §5.

```bash
pnpm outbox:status                                   # full snapshot
pnpm outbox:status --limit 50                        # more dead-letter rows (max 200)
pnpm outbox:status --type user.verification_code.requested
pnpm outbox:status --help                            # usage, options, exit codes
```

| Option         | Rule                                                                     |
| -------------- | ------------------------------------------------------------------------ |
| `--limit <n>`  | Dead-letter rows to list. Integer 1–200, default 20. Enforced strictly.  |
| `--type <t>`   | One **registered** event type (the handler list). Invented types exit 2. |
| `--help`, `-h` | Usage; no database connection is opened.                                 |

Exit codes: `0` report printed · `1` database unavailable/query failed ·
`2` invalid arguments. Unknown options, duplicate options, missing values,
out-of-range limits and unregistered types all exit `2` before connecting.

### Output fields

| Field                                       | Meaning                                                                                                                                                                                        |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Pending backlog (status=pending)`          | Rows waiting to be claimed. The total includes unhandled types.                                                                                                                                |
| Registered-type lines                       | One line per registered event type, **zeros included**, sorted — a stable diff between runs.                                                                                                   |
| `Unhandled pending (no registered handler)` | Pending rows whose `type` has no handler in this release.                                                                                                                                      |
| `Processing (status=processing)`            | Rows a worker holds a claim on right now (in flight, not backlog).                                                                                                                             |
| `Dead letters (status=failed)`              | Rows that reached the attempt ceiling and are retained for inspection/requeue.                                                                                                                 |
| `Recent dead letters`                       | Newest first (`updatedAt` desc, `_id` desc), capped by `--limit`; `more exist` marks truncation. Each row shows `type`, `status`, `attempts`, `created`, `updated` and a sanitised last error. |

### Interpreting unhandled backlog

Non-zero `Unhandled pending` means events were enqueued for a type no handler
in this release registers (e.g. a rollback to an older build, or a typo in an
enqueue path). Those rows stay `pending` and are never claimed. **Do not
delete them** — they carry the only record of the intended delivery. Compare
the type against the handler list in `src/modules/notifications/mail-event-types.ts`;
the fix is deploying/registering the handler, not data surgery. The same
condition is exported label-free as `outbox_pending_unhandled`
(see [`observability-alerts.md`](./observability-alerts.md) A9).

### Interpreting dead letters

`Dead letters` counts rows with `status=failed`. A non-zero
`outbox_deliveries_total{outcome="dead_letter"}` rate usually explains them.
Read the sanitised last error for the cause class (SMTP/provider vs internal),
then follow the manual requeue procedure in
[`notifications-outbox.md`](./notifications-outbox.md) §5. A rising
`outcome="superseded"` counter means claims are being lost (duplicate workers
or slow DB writes), not that deliveries failed.

### Database access and safety

- Uses the application's own connection configuration (`MONGODB_URI`, the
  same `connectDb`/`disconnectDb` used by the server). Any account that can
  read `outbox_events` is sufficient; no elevated role or extra grant is
  required for the tool.
- **Read-only by construction and by test.** Only `aggregate`, `find` and
  `countDocuments` are issued, and the module that connects does not compile
  any mongoose model (model compilation would build indexes as a side effect).
  `tests/db/outbox-status.db.test.ts` spies on the driver's write methods,
  asserts no `$out`/`$merge` aggregation stage, and diffs the collection
  before/after.
- **This CLI does not retry, replay, delete, repair, claim or release
  events.** Requeueing is a manual, reviewed operation per
  `notifications-outbox.md` §5.
- Never printed: payloads, recipients, aggregate/event ids, OTPs, tokens,
  sealed secrets, connection strings or environment values. `lastError` is
  masked (emails, URLs, bearer material, `token=`/`secret=`-style fragments)
  and truncated to 200 characters.

### Troubleshooting

| Symptom                                                                   | Meaning                                                           | Action                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exit `1`, "cannot read the outbox - database unavailable or query failed" | No connection, wrong `MONGODB_URI`, or the user lacks read access | Confirm `MONGODB_URI` is present in this environment and the database is reachable (`/health/ready` reports `database`); then retry. The tool deliberately does not echo the driver error (it can contain hosts/credentials). |
| Exit `2`, "not a registered event type"                                   | The type is not in `mail_event_types`                             | Use a listed type; a new type needs a registered handler first.                                                                                                                                                               |
| Empty report with a non-empty database                                    | Filter is too narrow, or the rows are `delivered`                 | Re-run without `--type`; `delivered` rows are intentionally excluded.                                                                                                                                                         |
| Slow response                                                             | Query budget is 5s per query                                      | Investigate DB health/latency; large collections are covered by the `status, nextAttemptAt, createdAt` index.                                                                                                                 |

## 7. Failure response runbook

### R1. Database unreachable (readiness 503, `database: down`)

- **Signal:** `/health/ready` 503; liveness still 200.
- **Diagnose:** MongoDB process/network health; startup logs if fresh boot;
  recent deploys.
- **Safe action:** restore MongoDB; do not restart the app first — the
  existing connection recovers and readiness flips back automatically.
- **Evidence:** readiness returns `database: up`, `status: ok` without a
  restart (test-verified).
- **Escalation:** if the connection is established but ping fails
  (`readiness ping failed` warnings in logs), treat as pool/socket
  exhaustion — capture logs, then restart is the last resort. A merely
  disconnected database produces no such warning (degraded readiness only).

### R2. Job failing every tick

- **Signal:** `job_runs_total{status="failure"}` rising; `job_retries_total`
  rising; `job_last_success` stale.
- **Diagnose:** scheduler logs (`job attempt failed; retrying`, `job failed`
  with `err`); check the job's downstream dependency.
- **Safe action:** fix the dependency; the job retries next interval
  automatically. No manual lease surgery.
- **Evidence:** next `status="success"` run; retries stop climbing.

### R3. Lease loss

- **Signal:** `job_lease_lost_total` increment; log `job lease lost`.
- **Diagnose:** duplicate app instances (rolling deploy) or slow DB
  (heartbeat misses) — check instance count and `job_leases` owner/expiry.
- **Safe action:** usually none (single loss during deploy is expected);
  repeated loss for one job means find the second instance.

### R4. Auth failure spike

- **Signal:** `auth_failures_total` by `reason`/`audience` (see alerts A1–A3).
- **Diagnose:** `bff_auth` = header/secret problem; `invalid_credentials` =
  credential attack or broken client; `unavailable` = missing BFF secret
  config. Cross-check `login_failed` audit events.
- **Safe action:** rotate the affected BFF secret via the BFFs if
  `bff_auth`; never log secrets while diagnosing.

### R5. Shutdown during outage

- **Signal:** readiness already 503 (`shutdown` gate + DB down).
- **Safe action:** let the sequence finish — DB disconnect and scheduler
  stop are safe no-ops when already down (test-verified). Do not kill -9
  unless the forced-exit timer fires.

### R6. MongoDB outage detected mid-run

- **Signal:** `/health/ready` 503 with `data.database: "down"` while
  `/health/live` stays 200; DB-backed requests fail with the standard error
  envelope (no driver internals, verified in `recovery-health.db.test.ts`).
- **Meaning:** the process is healthy, its database dependency is not. The
  `readyState` check returns `down` **without** logging (a disconnected probe
  must not flood logs); only a _connected-but-ping-that-throws_ case logs one
  bounded `readiness ping failed` warning.
- **Read-only checks:**
  ```bash
  curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/health/live   # expect 200
  curl -s http://127.0.0.1:3000/health/ready                                  # expect 503 + database: down
  pnpm smoke:health http://127.0.0.1:3000                                     # non-zero exit
  ```
- **Do not** restart the app to "fix" a database outage: readiness recovers by
  itself once the driver reconnects (see R7). Restarting only adds a cold
  start and drops in-flight work.

### R7. MongoDB reconnection (no process restart)

- **Signal:** `/health/ready` returns 200 again with `data.database: "up"`;
  the next DB-backed request succeeds. Same process, same connection pool.
- **What happens:** the driver reconnects in place; readiness reports the new
  state on the next probe. No stale readiness is cached (the probe pings on
  every call) — verified in `recovery-health.db.test.ts`.
- **Verify (read-only):**
  ```bash
  pnpm smoke:health http://127.0.0.1:3000
  pnpm outbox:status            # backlog must be readable again
  ```
- If readiness stays 503 while MongoDB is confirmed reachable, the connection
  may be established but pinging failing (pool/socket exhaustion): check for
  `readiness ping failed` warnings and treat a restart as the last resort.

### R8. Scheduler restart and expired-lease recovery

- **Normal restart:** graceful shutdown stops new work, aborts and awaits the
  active run, then releases the lease (§4). The restarted process acquires it
  and resumes on the next interval — verified in
  `recovery-scheduler-shutdown.db.test.ts` and
  `recovery-lease-safety.db.test.ts` (a stale owner can never overwrite the
  new owner's recorded state).
- **Crashed process (no graceful shutdown):** the lease stays owned until
  `nextRunAt` (its expiry) passes; the next tick takes it over, emits
  `job_lease_recovered_total` and logs `recovered expired job lease`. The job
  then runs normally — a crash cannot block a job permanently (verified).
- **Read-only inspection** (no manual lease surgery is documented or needed):
  ```bash
  pnpm outbox:status                      # confirms the worker heartbeat path is alive
  # job_leases: _id, owner, nextRunAt, lastStatus, lastFinishedAt (read-only fields)
  ```
- **Never** edit or delete `job_leases` by hand. If a job keeps recovering,
  treat it as restart-loop/DB-latency diagnosis (§3, alert A8), not a lease
  edit.

### R9. Outbox backlog, unhandled and dead-letter investigation

`pnpm outbox:status` is the read-only inspection tool (§6). Use it before and
**after** any recovery action to prove the state did not move unexpectedly.

| Situation                                | Read-only check                                                        | Meaning / safe action                                                                                                                                                                                              |
| ---------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Backlog growing                          | `pnpm outbox:status` (`Pending backlog`)                               | Worker is not running, or the DB/lease is unhealthy (§3). Fix the cause; do not delete rows.                                                                                                                       |
| Pending but not draining, no errors      | `Processing` count > 0 for a long time                                 | A worker crashed mid-batch. Rows older than 10 minutes are released automatically and retried — wait one tick, then re-check.                                                                                      |
| `Unhandled pending` > 0                  | `pnpm outbox:status`                                                   | Events exist for an event type this build does not register. They stay pending by design. Compare with `src/modules/notifications/mail-event-types.ts`; the fix is deploying the handler, **never** deleting rows. |
| Dead letters                             | `pnpm outbox:status --limit 50` (`Dead letters`, sanitised last error) | Rows at the attempt ceiling. Diagnose the provider/cause; requeueing is a separate **mutating** operation (not provided by this tool) documented in `notifications-outbox.md` §5.                                  |
| Deliveries failing but not dead-lettered | `outbox_deliveries_total{outcome="retry"}` (metrics)                   | Expected backoff. Only the ceiling creates a dead letter.                                                                                                                                                          |

**Read-only vs mutating:** `pnpm outbox:status` and the metrics endpoint only
read. Requeueing, replaying, deleting or repairing an event is mutating,
requires an approved procedure (`notifications-outbox.md` §5), and is
**not** implemented as a command in this repository.

### R10. Post-recovery verification checklist (all read-only)

1. `curl -s http://127.0.0.1:3000/health/live` → 200.
2. `curl -s http://127.0.0.1:3000/health/ready` → 200 with `database: "up"`,
   `dependencies.scheduler: "healthy"`.
3. `pnpm smoke:health http://127.0.0.1:3000` → exit 0.
4. `pnpm outbox:status` → backlog draining, no new unhandled types, dead-letter
   count not growing.
5. Metrics (if enabled): `job_runs_total{status="success"}` advancing for each
   job, `job_last_success_timestamp_seconds` recent, `job_lease_lost_total`
   flat, `auth_failures_total{reason="unavailable"}` zero.
6. Only then restore traffic to the instance. Nothing in this checklist
   mutates data.

### R11. Email delivery failing

- **Signals:** `outbox_deliveries_total{type=~"user\\.|staff\\.",outcome="retry"}`
  rising (or `dead_letter`), growing `pnpm outbox:status` backlog for mail
  types, and one of these log lines:
  - `smtp is not configured — outgoing email is disabled` (boot),
  - `smtp connection could not be verified` (boot, configured but unreachable),
  - `email submission failed` (send attempt failed),
  - `email submission rejected by provider` (provider refused every recipient).
- **Distinguish the three cases before acting:**

  | Case                | Evidence                                                                          | Action                                                                                                   |
  | ------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
  | Not configured      | boot warning; sends never attempted                                               | set the SMTP group (all three values) and restart. Email is optional; the app is healthy without it.     |
  | Configured, failing | `smtp connection could not be verified` / `email submission failed` with an `err` | fix connectivity or the provider-side auth/config; the outbox retries with backoff.                      |
  | Recipients rejected | `email submission rejected by provider` (message id + rejected count only)        | investigate the address/provider policy. The event stays retryable; it is **not** recorded as delivered. |

- **Read-only checks:** `pnpm outbox:status` (backlog/dead letters by type),
  the metrics listed above, and the logs. Recipient addresses, codes and
  tokens are never logged; do not add them while debugging.
- **Do not** call the mailer by hand, replay events or write to
  `outbox_events`. Requeueing a dead letter is a separate **mutating**
  operation (`notifications-outbox.md` §5) and remains an approved-procedure
  action, not a command in this repository.
- **Bounce handling is not implemented.** `accepted` only means the provider
  queued the message; there is no webhook/DSN consumer, so a mailbox bounce
  is invisible here. Do not claim delivery from the log line, and do not
  improvise provider webhooks — the provider decision is still OPEN
  (`notifications-outbox.md` §4).

### R12. Malware scanner (ClamAV `clamd`) unavailable (X-FILE-01)

- **Signals:** every file upload answers `503 SERVICE_UNAVAILABLE` ("The file could not be checked for malware right now."),
  or the boot log says `CLAMD_SOCKET/CLAMD_HOST is not set: file uploads will answer 503 …`. The server fails closed:
  it never stores a file it could not scan, and nothing is marked `clean`.
- **Checks:** `clamd` service state (`systemctl status clamav-daemon`), socket permissions for the app user
  (`/var/run/clamav/clamd.ctl`) or the private TCP listener (`127.0.0.1:3310`), signature freshness
  (`freshclam --version`, `/var/log/clamav/freshclam.log`), and that `StreamMaxLength` in `clamd.conf` is at least the
  10 MB upload ceiling. `CLAMD_SOCKET` and `CLAMD_HOST` must never both be set (boot fails on that pair).
- **Setup (host or private sidecar, Singapore):** install `clamav-daemon` and `clamav-freshclam`, enable both services,
  expose either the local socket or `TCPAddr 127.0.0.1` / `TCPSocket 3310` (never a public port), then set the matching
  `CLAMD_*` variables in the deployment environment and restart the API. Provision about 1–2 GB RAM for `clamd`.
- **Rules:** do not bypass the scanner, do not set a dev/test mode in production, and do not upload infected files to
  Cloudinary by hand. Infected uploads are already quarantined (row with `scan: "quarantined"`, no stored bytes) and
  the `file-sweep` job deletes them after 30 days; the uploader sees only the generic 422 message.

### R13. Legacy public files (X-FILE-02 follow-up)

Old project files uploaded before private delivery sit in Cloudinary as `upload` (public). The migration is
`pnpm media:privatize` (dry run, changes nothing) and `pnpm media:privatize --apply` (renames each asset to
`private` with the same public id and updates both the attachment and media rows). It requires Cloudinary
credentials, skips quarantined and deleted rows, reports failures per public id without touching a failed row's
rest of the batch, and is safe to rerun. Use `--limit=N` for a capped batch; the Admin API check used only for an
already-private rerun is rate-limited on Cloudinary's free plan. After the pass, a second dry run should report
0 legacy files.

## 8. Backup and disaster recovery — pending approval

**Not implemented.** Backup configuration, restore drills, RPO/RTO and DR
objectives are OPEN under X-OPS-01 (see M16-T10). No backup provider is
configured, no production backup/restore has been run, and this runbook
claims no disaster-recovery readiness. When M16-T10 lands, add: backup
creation/verification, isolated restore drill, and the approved RPO/RTO —
each with its own verified test, following the same evidence standard as
§§2–4.

Outbox/delivery recovery (M2-T07) is implemented for approved lifecycle
mail — see [`notifications-outbox.md`](./notifications-outbox.md) §5
(backlog/dead-letter signals, stuck-claim release after 10 minutes,
dead-letter query + manual requeue). Broader channel/retention policy
stays X-NOT-01 OPEN.

Also pending (do not improvise): external error tracking and alert
delivery (X-OPS-01 → M16-T12), hosting-topology draining (X-OPS-01).

## 8a. Money operations (P8) and cutover checklist (P9)

**Daily run.** The `money-daily` job ticks hourly and, once a day after 06:00 Asia/Dhaka, auto-releases milestones
submitted 14 or more days ago (never disputed ones), sends the day-7 and day-13 client reminders, and runs the
reconciliation. It marks the day done only after the work finished, and every step is idempotent, so a failed run is
retried on the next tick and a double run changes nothing. To run the release now, an admin uses **Funds → Run release**.

**Reconciliation.** Finance records the partner's statement balance in **Funds → Client-money account**. The daily run
compares it with the ledger's cash at the partner. Three outcomes: _no statement_ (never shown as matched), _matched_,
_discrepancy_ (audited, alerted to everyone with `revenue`, open until resolved by hand with a note). If the panel says
"The ledger does not balance", stop all payouts and escalate to an engineer: that is a bug, not a bookkeeping difference.

**Payouts.** Approving a payout needs all four checks green. There is no override. A failed transfer is reversed with
`failPayout` (an internal command used by the future provider webhook), which returns the amount to the agency's
balance with a reversing posting. Never edit or delete ledger rows: the model refuses it.

**No fee scheduled.** Releases are refused (HTTP 412) until a `transaction` fee version exists. In development
`pnpm seed:fees-demo` schedules placeholder versions; never run it against production (it refuses).

**Legal pages.** Nothing is public until an admin publishes it under Settings → Legal pages; a published version is
immutable and the earlier text is kept. The public read is `GET /api/v1/auth/legal/{page}` and answers 404 until then.

**Cutover checklist (before real users).**

1. `USE_MOCK_DATA=false` on admin (production refuses mock at startup) and `NEXT_PUBLIC_DISPLAY_CURRENCY=BDT`.
2. `TRUST_PROXY` set to the real proxy count (see `hosting-and-proxies.md`); `CORS_ORIGINS` set to the web and admin origins.
3. SMTP, Cloudinary and AI provider configured; regions recorded (N-LEG-02 is still open).
4. Consent wording set (the demo seed is development only), legal pages drafted by the legal adviser and published.
5. A transaction fee version scheduled with the owner's real value; the minimum withdrawal confirmed.
6. First statement balance recorded so reconciliation is not "no statement".
7. Backups and a restore drill (section 8) — still not done.

**Incident playbook (money).**

- _Reconciliation discrepancy_: do not resolve until the cause is written down; check the last statement date, then
  unconfirmed refunds (`processing`) and payouts (`sent`) — those are in transit and explain most differences.
- _Double-looking payout_: look up the payout and its ledger keys (`payout:{id}:sent`, `:paid`, plus `:failed`); the
  keys are unique, so a true double posting cannot exist. A payout that failed and was retried carries the round number
  on every later key (`payout:{id}:sent:1`, `:paid:1`), so each round posts its own debit and a retry can never pay the
  same balance twice. A second request is a second payout and needs its own approval.
- _Client says money left but no fund_: no money enters from the console; funding is recorded only by the payment
  partner's webhook, which is not built. Escalate to the owner; do not create a fund by hand in the database.

## 9. M2-T12 / M2-T13 status and evidence

Status reflects only what code and tests in this repository demonstrate.

### M2-T12 — Health and readiness: **DONE** (engineering scope)

| Criterion                                                  | Status                 | Evidence                                                                                                         |
| ---------------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Liveness independent of the database                       | Verified               | `health-readiness.db.test.ts`, `recovery-health.db.test.ts`                                                      |
| Readiness fails when MongoDB is disconnected               | Verified               | `health-readiness.db.test.ts`, `recovery-health.db.test.ts`                                                      |
| Readiness fails when a real ping fails                     | Verified               | `health-readiness.test.ts` (ping throws)                                                                         |
| `up` is never reported without a verified ping             | Implemented + verified | `get-health-status.query.ts` (missing DB handle ⇒ down + bounded warn), `health-readiness.test.ts`               |
| Failed ping logs safely                                    | Verified               | `health-readiness.test.ts`: message is `readiness ping failed`, bindings carry only `err`/`reason`               |
| Scheduler startup/shutdown/restart reported                | Verified               | `health-states.db.test.ts` (503 on stop, 200 on restart, no stale state)                                         |
| Optional notifications provider never blocks readiness     | Verified               | `health-readiness.db.test.ts`, `health-states.db.test.ts` (`not_configured` with 200)                            |
| No credentials, hosts, stacks or config in responses       | Verified               | health suites assert exact schema + forbidden patterns                                                           |
| Response schema/HTTP semantics preserved                   | Verified               | `health-states.db.test.ts` asserts exact key sets; 200/503 unchanged                                             |
| Outbox backlog does not affect readiness; no new threshold | Verified               | `health-states.db.test.ts` (pending/dead-letter/unhandled present, readiness stays 200, no backlog fields added) |

### M2-T13 — Operations runbook and recovery verification: **IN PROGRESS**

| Criterion                                                                | Status      | Evidence                                                                                           |
| ------------------------------------------------------------------------ | ----------- | -------------------------------------------------------------------------------------------------- |
| MongoDB disconnect detection + readiness 503                             | Verified    | `health-readiness.db.test.ts`, `recovery-health.db.test.ts`                                        |
| Recovery after reconnect, no restart, no stale state                     | Verified    | `recovery-health.db.test.ts`                                                                       |
| DB-dependent operations fail safely during the outage                    | Verified    | `recovery-health.db.test.ts` (standard envelope, no driver internals)                              |
| Scheduler start / lease ownership / no duplicate execution               | Verified    | `job-scheduler.db.test.ts`, `recovery-lease-safety.db.test.ts`, `scheduler-reliability.db.test.ts` |
| Job timeout / renewal-failure abort / shutdown upper bound / cleanup     | Verified    | `scheduler-reliability.db.test.ts`                                                                 |
| Expired lease recovered; a crash never blocks a job                      | Verified    | `observability-lease.db.test.ts`, `recovery-lease-safety.db.test.ts`                               |
| Stale worker cannot overwrite newer lease state                          | Verified    | `recovery-lease-safety.db.test.ts`                                                                 |
| Shutdown stops new work and completes the active run                     | Verified    | `recovery-lease-safety.db.test.ts`, `recovery-scheduler-shutdown.db.test.ts`                       |
| Restart resumes jobs without overlapping execution                       | Verified    | `recovery-lease-safety.db.test.ts`, `recovery-scheduler-shutdown.db.test.ts`                       |
| Outbox backlog/unhandled/dead letters stay inspectable during failures   | Verified    | `recovery-outbox.db.test.ts`, `outbox-status.db.test.ts`                                           |
| Recovery never resets delivery state; inspection never delivers          | Verified    | `recovery-outbox.db.test.ts`                                                                       |
| Runbook procedures use real commands, read-only vs mutating is explicit  | Documented  | §6, §7 (R6–R10)                                                                                    |
| Backup/DR provider, frequency, retention, RPO/RTO, restore authorization | **BLOCKED** | X-OPS-01 + owner decision (M16-T10); §8                                                            |
| Production alert delivery and threshold calibration                      | **BLOCKED** | X-OPS-01 → M16-T12; `observability-alerts.md`                                                      |

T13 therefore stays **IN PROGRESS**: every independently testable recovery
behaviour is implemented, documented and covered by tests, but the
backup/disaster-recovery half cannot be completed without the hosting and
retention decisions named above. No RPO/RTO, backup schedule or restore
procedure is claimed here.
