# Operations runbook (M2-T13)

Verified behavior only. Every procedure below maps to code that exists and
tests that run (`pnpm verify`, `pnpm test:db`). Anything that needs hosting,
an external monitoring vendor, backups or an outbox is marked **pending
approval** — no RPO/RTO, dashboard URL or alert destination is invented here.

Companion documents: [`mongodb-production-setup.md`](./mongodb-production-setup.md)
(deploy users, index sync), [`observability-alerts.md`](./observability-alerts.md)
(alert conditions, severity, calibration),
[`logging-and-redaction.md`](./logging-and-redaction.md) (what may be logged),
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

- `database` — mandatory. `down` ⇒ readiness 503.
- `scheduler` — mandatory after startup (bootstrap order: DB connect →
  register jobs → scheduler start → listen → startup-complete). Reported
  from `JobScheduler.isStarted()`; lease owner/host are never exposed.
- `notifications` — outbox worker (M2-T07): `healthy` only when the
  scheduler is started **and** the `outbox-delivery` job is registered,
  else `not_configured`. It never blocks readiness (optional subsystem).
  Channel/retention policy beyond approved lifecycle mail stays
  X-NOT-01 OPEN — see [`notifications-outbox.md`](./notifications-outbox.md).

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

Lifecycle: jobs register before `start()` (registration after start throws);
each tick acquires a Mongo lease (`job_leases`), heartbeats at
`leaseMs/3`, retries with exponential backoff + jitter up to `maxAttempts`
(default 3), records the outcome, then releases with
`nextRunAt = finishedAt + intervalMs`. `stop()` aborts in-flight runs and
waits for them to settle.

Signals (see §5 for names): `job_runs_total{status}`, `job_retries_total`,
`job_lease_lost_total`, `job_lease_failures_total{operation}`,
`job_lease_recovered_total`, `job_last_success_timestamp_seconds`,
`job_duration_seconds`.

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
- Renewal **error** (DB/driver throw) → `job_lease_failures_total{operation="renew"}`
  and a `job lease renewal failed` warning; it is deliberately _not_ also
  counted as a lease loss, so one incident cannot appear as two signals.
- Contended acquisition (another instance is the leader) →
  `job_lease_failures_total{operation="acquire"}` at `debug` level. This is
  normal on non-leader instances; alert only together with a stale
  `job_last_success_timestamp_seconds` (A8).
- Recovered stale lease (previous owner died, lease expiry passed) →
  `job_lease_recovered_total` and a `recovered expired job lease` warning.
- Shutdown abort → the run records `aborted: scheduler shutdown`; shutdown
  waits for in-flight runs, then logs `job scheduler stopped` with
  `inFlight`/`waitedMs`.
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

## 5. Observability (actual signals only)

Registry: the single `MetricsRegistry` (`src/middleware/metrics.middleware.ts`);
`/metrics` mounts only when `METRICS_ENABLED` (off by default in
production — scrape over a private network). Alert conditions, severity and
calibration live in [`observability-alerts.md`](./observability-alerts.md).

| Metric                               | Labels                                                                                                                                   | Meaning                                                     |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `http_requests_total`                | `method, route, status_code`                                                                                                             | every request (route is the matched pattern, never raw ids) |
| `http_request_duration_seconds`      | `method, route, status_code`                                                                                                             | latency histogram                                           |
| `http_requests_in_flight`            | `method`                                                                                                                                 | currently processing                                        |
| `auth_failures_total`                | `audience` (`staff`\|`user`), `reason` (`missing_token`, `invalid_token`, `forbidden`, `bff_auth`, `invalid_credentials`, `unavailable`) | auth failures; closed enums — never email/user id/IP/token  |
| `job_runs_total`                     | `job, status` (`success`\|`failure`)                                                                                                     | completed job runs                                          |
| `job_duration_seconds`               | `job`                                                                                                                                    | run duration histogram                                      |
| `job_last_success_timestamp_seconds` | `job`                                                                                                                                    | last success (lag alert input)                              |
| `job_retries_total`                  | `job`                                                                                                                                    | retry attempts beyond the first                             |
| `job_lease_lost_total`               | `job`                                                                                                                                    | heartbeat/release lease losses                              |
| `job_lease_failures_total`           | `job`, `operation` (`acquire`\|`renew`\|`release`)                                                                                       | lease operation failures (renew errors, not renew-false)    |
| `job_lease_recovered_total`          | `job`                                                                                                                                    | stale leases taken over after the previous owner expired    |
| `outbox_deliveries_total`            | `type`, `outcome` (`delivered`, `retry`, `dead_letter`, `no_handler`, `superseded`)                                                      | recorded outbox transitions only                            |
| `outbox_pending`                     | `type` (registered types only)                                                                                                           | pending+processing outbox backlog                           |
| `outbox_pending_unhandled`           | none                                                                                                                                     | outbox backlog with no registered handler                   |
| `process_uptime_seconds`, `nodejs_*` | `service`                                                                                                                                | process/runtime (prom-client defaults)                      |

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
