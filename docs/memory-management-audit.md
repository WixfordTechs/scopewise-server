# Server memory management audit and hardening — 2026-12-20

Scope: `scopewise-server` at baseline `334408f` (branch `mahin`). `scopewise-web` (`86c8191`) and
`scopewise-admin` (`0fcabb4`) were inspected only for preflight state and were not modified.

> Follow-up sprint: see [`memory-hardening-follow-up.md`](./memory-hardening-follow-up.md) for the
> upload concurrency gate, real Chromium PDF stress verification, and the database growth review.

This is an implementation audit plus targeted fixes and a repeatable local measurement script. It is
not a production-scale benchmark and not a formal third-party memory-profiling engagement. No
staging, production, Atlas, Railway or DNS resources were touched.

## 1. Repository preflight

| Repository         | Branch  | Initial HEAD | Initial working tree | Ahead / behind |
| ------------------ | ------- | ------------ | -------------------- | -------------- |
| `scopewise-server` | `mahin` | `334408f`    | clean                | ahead 17       |
| `scopewise-web`    | `mahin` | `86c8191`    | clean                | ahead 17       |
| `scopewise-admin`  | `mahin` | `0fcabb4`    | clean                | ahead 12       |

Preflight matched the expected baseline for all three repositories; there were no baseline
differences or untracked files in the server at the start. Final HEADs and working-tree status are
reported in the handoff response after the commit.

## 2. Runtime and memory configuration

| Area              | Observed configuration                                                                                                                                                                                                                                                      | Classification                                                                                                                                                                                                                                                                |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js           | `engines.node: >=22.0.0 <27`; `.nvmrc: 24`; local verification runtime `v26.15.0`                                                                                                                                                                                           | supported range; no heap cap in repository                                                                                                                                                                                                                                    |
| Node heap limit   | none set in `package.json`, `railway.toml` or scripts; V8 default based on host memory                                                                                                                                                                                      | inherited from runtime — deliberately not changed without a measured workload target                                                                                                                                                                                          |
| Startup/bootstrap | `server.ts` connects MongoDB, registers jobs, starts scheduler, starts HTTP listener, then marks startup complete; startup failure path calls shutdown                                                                                                                      | explicit                                                                                                                                                                                                                                                                      |
| HTTP timeouts     | `keepAliveTimeout 65s`, `headersTimeout 30s`, `requestTimeout 30s`, request middleware budget `REQUEST_TIMEOUT_MS` (default `15s`)                                                                                                                                          | explicit                                                                                                                                                                                                                                                                      |
| Body limits       | global JSON/urlencoded `BODY_LIMIT` default `1mb`; `urlencoded extended:false, parameterLimit:100`; three authenticated upload routes use route-local raw limit `15mb`, service rejects files over `10MB`                                                                   | explicit and consistent                                                                                                                                                                                                                                                       |
| MongoDB pool      | `maxPoolSize 100` production / `10` other; `minPoolSize 5` production / `0` other; `waitQueueTimeoutMS 2s`, `maxIdleTimeMS 60s`, `serverSelectionTimeoutMS 15s` prod / `5s` other, `socketTimeoutMS 45s`, `bufferCommands:false`                                            | explicit; production pool size should be reviewed against the chosen Atlas tier before launch                                                                                                                                                                                 |
| Background jobs   | `JobScheduler` registers `media-cleanup`, `file-sweep`, `brief-retention`, `user-erasure`, `money-daily`, `staff-invite-expiry`, `outbox-delivery`; lease-based, per-job timers `unref()`, active runs tracked, per-job timeout default 15m, bounded shutdown (30s default) | explicit; `brief-retention` (DS-11) added with batched purge and scheduler abort-signal handling; scheduler hardening 2026-12-21 adds live-lease renewal fence, timeout/abort race, deterministic shutdown bound, active gauge (tested in `scheduler-reliability.db.test.ts`) |
| Mailer            | pooled nodemailer transport, max 3 connections / 100 messages, closed on shutdown                                                                                                                                                                                           | explicit                                                                                                                                                                                                                                                                      |
| PDF rendering     | Chromium launched per render; previously unbounded; now capped by `PDF_RENDER_CONCURRENCY` default `2` (1–8) with a bounded queue                                                                                                                                           | explicit after this change                                                                                                                                                                                                                                                    |
| Rate limiter      | global + route limiters use `express-rate-limit` MemoryStore by default; `RATE_LIMIT_STORE=mongo` available for multi-instance                                                                                                                                              | environment-dependent; memory keys are bounded by two windows per limiter                                                                                                                                                                                                     |
| Logging           | pino; redaction bounded to depth 6, 50 array items, 100 object keys; health/metrics quiet paths; request timeout/rate-limit logs bounded                                                                                                                                    | explicit                                                                                                                                                                                                                                                                      |
| Process shutdown  | `SIGTERM`/`SIGINT`/`SIGQUIT`/`SIGHUP` registered once; idempotent shutdown with production drain delay, shutdown timeout, forced exit, scheduler stop, HTTP close, DB disconnect, SMTP close, log flush                                                                     | explicit                                                                                                                                                                                                                                                                      |
| Container memory  | `railway.toml` does not set a memory limit or `NODE_OPTIONS`                                                                                                                                                                                                                | environment-dependent — operational recommendation below                                                                                                                                                                                                                      |

No explicit heap limit or upload-concurrency limit was added blindly. The verified pressure points are
fixed at their source; the heap limit remains an ops decision based on staging measurements.

## 3. Memory-risk findings by severity

### CRITICAL

None verified.

### HIGH

#### H1 — Unbounded concurrent Chromium processes for PDF documents

- **Files/locations:** `src/shared/pdf/chromium.ts:19-57` (launch/render path); callers
  `src/modules/documents/documents.service.ts` (`render`, `renderBrief`) and
  `src/modules/money/services/invoice.service.ts:268`; exposed through
  `GET /api/v1/staff/briefs/:briefId/documents`, `GET /api/v1/auth/market/projects/:id/documents`
  and `GET /api/v1/auth/market/invoices/:id/document` (routes in `src/modules/documents/documents.routes.ts:20`
  and `src/modules/marketplace/routes/market.customer.routes.ts:585-604`).
- **Root cause:** `renderPdf` launched a fresh `puppeteer-core` Chromium process per request and
  closed it in `finally`, but there was no concurrency or waiting-queue bound. A burst of
  authenticated requests could launch as many browsers as the global per-IP rate limit allows
  (default 120/minute per IP), each costing a few hundred MB of RSS. The browser close call also had
  no timeout, so a wedged browser could retain a process/slot.
- **Impact:** container/host OOM, process restart, or severe latency for unrelated requests. This is
  the largest per-request allocation in the application and runs in the same process/host as the API
  and (per deployment assumptions) ClamAV.
- **Reproducible:** the admission defect is directly reproducible with a fake Puppeteer launcher
  (`tests/unit/pdf-rendering.test.ts`, concurrency gate tests); real Chromium is not installed in this
  environment, so actual browser RSS was not measured locally.
- **Fix implemented:** `PDF_RENDER_CONCURRENCY` (default `2`, 1–8) controls concurrent browser
  launches; waiting queue is capped at `concurrency × 4` and rejects overflow with `503`; every slot is
  released in `finally`; browser close is bounded to 5 seconds and SIGKILLs a stuck browser process.
- **Verification:** unit tests prove no more than configured browsers launch, queued work starts when
  a slot frees, and overflow rejects with 503. Typecheck/lint pass.

### MEDIUM

#### M1 — Revenue dashboard loaded the entire six-month revenue ledger into Node memory

- **File/location:** `src/modules/money/services/revenue.service.ts:28-104` (previous implementation
  used one unbounded `LedgerEntryModel.find({...}).sort(...)` and filtered it in JS for every
  stream/month; current implementation at lines 42-78).
- **Root cause:** six months of append-only ledger lines were materialized as JS objects and scanned
  `revenue_streams × months` times to build the chart, even though only six monthly sums and the newest
  50 lines are displayed. Memory and CPU grew linearly with ledger history.
- **Impact:** avoidable heap/RSS spike and event-loop CPU on each staff revenue view as financial
  history grows; can contribute to GC pressure and slow requests.
- **Reproducible:** deterministic DB test inserts 62 ledger lines and asserts aggregation parity plus
  the 50-row list bound (`tests/db/resource-boundaries.db.test.ts`); existing `tests/db/money.db.test.ts`
  still verifies the revenue view equals the ledger balance.
- **Fix implemented:** MongoDB aggregation groups signed totals by revenue account and
  `+06:00` month; a separate newest-50 `.find(...).limit(50).lean()` query serves the ledger list.
  Response shape and values are unchanged (verified by tests).

#### M2 — Outbox stuck-lease release loaded every stuck row at once

- **File/location:** `src/shared/outbox/outbox.service.ts:18,175-216` (`releaseStuck`).
- **Root cause:** `OutboxModel.find({ status: "processing", claimedAt: { $lt: olderThan } })` had no
  limit and pushed one entry per dead-lettered row into `deadLetteredTypes`. A crash/recovery backlog
  could load an unbounded array in one worker tick.
- **Impact:** memory spike on recovery after a crash with a large stuck backlog; slower recovery.
- **Fix implemented:** bounded batch of 200, deterministically sorted by `claimedAt, _id`; the worker's
  next tick continues the backlog. Existing dead-letter semantics and metric counts are unchanged.
- **Verification:** new DB test drains 5 stuck rows with limit 2 in three passes and asserts all rows
  end pending with one recorded crashed attempt.
- **Outbox hardening 2026-12-21:** `claimBatch` now claims atomically one row at a time with a
  code-enforced ceiling of 100 (`outbox_claim_batch_max`), so the worker never pre-loads a candidate array
  and cannot be asked for an unbounded batch; the worker batch is 20. Per-event handler timeout is 30s
  (`outbox_delivery_timeout_ms`, below the 120s scheduler lease), aborting the signal and releasing/handling
  the claim safely. Covered by `outbox-reliability.db.test.ts`, `outbox-metrics.db.test.ts`,
  `outbox-schedule.test.ts`.

#### M3 — CRM board hydrated and transferred every lead with full embedded message bodies

- **File/location:** `src/modules/crm/services/crm.service.ts:107-130` (`snapshot`).
- **Root cause:** `CrmLeadModel.find().sort(...)` loaded complete lead documents (including up to 200
  embedded messages with 2,000-char text bodies, even though the board response only exposes
  `messageCount`) and hydrated Mongoose documents for every lead and active staff member.
- **Impact:** avoidable per-row memory and serialization/GC pressure that scales with lead history and
  message volume. The board response itself still returns every lead because pagination was not
  approved for N-ADM-04 (full prototype parity); that remaining product-shape risk is recorded in
  §6 rather than silently changing the API.
- **Fix implemented:** board query projects out message text/channel/direction/time (keeping only
  message ids for `messageCount`), uses `.lean()`, and projects staff to name/email/role with `.lean()`.
- **Verification:** existing `tests/db/crm.db.test.ts` board assertions still pass (messageCount
  preserved, message body absent from board, drawer still returns body).

#### M4 — Hung Cloudinary upload stream could retain the request buffer and leak/throw

- **File/location:** `src/shared/media/cloudinary.storage.ts:145-183` (`upload`).
- **Root cause:** the upload promise relied on Cloudinary's callback only. A hung `upload_stream`
  (callback never called) held the 10 MB upload buffer and socket indefinitely; there was no explicit
  timeout, no `stream.destroy()`, and no `error` listener on the stream.
- **Impact:** retained request buffers under a stuck storage dependency; an unhandled stream `error`
  event could terminate/crash request handling.
- **Fix implemented:** explicit `upload_timeout_ms` (60s) timer with `unref()`, stream `error`
  listener, `refusal` guard so late callbacks cannot double-settle, and `stream.destroy()` on timeout;
  timer cleared on success/failure. Timer applies only when the SDK has not synchronously settled.
- **Verification:** added unit tests for a never-answering stream (timeout + destroy) and a stream
  `error` event without callback; existing upload tests pass.

### LOW / INFORMATIONAL

| ID  | Location                                                                                            | Finding                                                                                                                                                                                                 | Action                                                                                                                                                                                                        |
| --- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L1  | `src/modules/brief/services/brief.service.ts:98-105`                                                | Brief list hydrated documents; switched to `.lean()` to reduce per-row heap overhead. List still returns all of a user's briefs (bounded by product/account activity; no pagination contract approved). | Fixed hydration; residual product decision noted.                                                                                                                                                             |
| L2  | `src/modules/brief/services/brief.service.ts` (`purgeAbandoned`)                                    | `purgeAbandoned` loaded all expired draft ids and issued one large `$in` delete; `briefRetentionJob` was not registered in `server.ts` yet.                                                             | **Fixed 2026-12-21:** batched (100 per pass), transactional per batch with dependants + brief, abort-signal aware; job registered via `server-jobs.ts` (tested in `server-jobs.test.ts`, `brief.db.test.ts`). |
| L3  | `src/modules/money/services/money.service.ts:172-200,461-487`                                       | Daily auto-release and manual release scan submitted milestones in full. Workload is active submitted milestones; if volume grows, paginate in batches.                                                 | Documented; no behavior change.                                                                                                                                                                               |
| L4  | `src/modules/ai/services/ai.service.ts:113-205,470,560`                                             | AI governance snapshot/evaluation loads all active golden cases and config versions; admin-only governance data is expected small but has no hard row cap.                                              | Documented; monitor as governance history grows.                                                                                                                                                              |
| L5  | `src/middleware/idempotency.middleware.ts:129-148`                                                  | If mounted, v1 middleware stores `JSON.stringify(body)` for every 2xx without a byte cap (the v2 `IdempotencyExecutor` has `maxResponseBytes`). Currently not mounted on any route.                     | Documented; add a byte cap when adoption is approved.                                                                                                                                                         |
| L6  | `src/modules/calendar/business-clock.ts:28-45`                                                      | `formatters` cache keyed by timezone has no explicit eviction; keys come from validated IANA calendar timezone and the calendar is a single settings row.                                               | Informational; no practical leak.                                                                                                                                                                             |
| L7  | `src/modules/media/services/media-cleanup.service.ts`, `src/modules/media/services/file.service.ts` | Sweeps are bounded (100 rows per pass) and signal-aware.                                                                                                                                                | Verified safe.                                                                                                                                                                                                |
| L8  | `src/shared/outbox/outbox.model.ts`                                                                 | Delivered/dead-lettered outbox rows have no TTL; database storage grows over time (not Node heap). Retention policy is pending X-NOT-01.                                                                | Operational/product recommendation (retention policy unchanged by outbox reliability hardening 2026-12-21).                                                                                                   |

## 4. Verified safe areas (no defect found)

- **In-memory collections/caches:** `LogRateLimiter` states map capped at 64 keys; Google JWKS map is
  replaced on refresh and only stores provider keys; payment provider registry and outbox handler
  registry are fixed code registries; outbox `exportedPendingTypes` is bounded by registered types;
  scheduler `jobs`/`timers`/`active` maps are bounded and cleared; no module-level request/user state
  or unbounded memoization found.
- **Timers/listeners:** scheduler timers are `unref()`ed and cleared in `stop()`; per-run heartbeat
  interval and shutdown abort listener are cleared in `finally`; request timeout timer is cleared on
  `finish`/`close`; HTTP close idle sweeper is cleared; Cloudinary health check timer is cleared;
  malware scanner clears its timer and destroys sockets on every finish path; ShurjoPay timeout clears
  its timer; process signal handlers are attached once. No WebSocket/change-stream listeners exist; no
  `.watch()`, `.cursor()`, `createReadStream`/`createWriteStream` usage in `src` or `server.ts`.
- **MongoDB/Mongoose:** one Mongoose connection opened at startup and closed on shutdown; no
  per-request `connect()`; `withTransaction` uses Mongoose session transaction cleanup and the
  idempotency executor ends its session in `finally`; reads generally paginate or bound (`BaseRepository.findMany`
  caps at 1,000); no change streams or unconsumed cursors.
- **Request/response handling:** global JSON/urlencoded caps and route-local raw caps are explicit;
  upload files stay in memory (10 MB max after validation) by design for ClamAV `INSTREAM` + Cloudinary
  streaming; compression is used; no file-system temp files are created; metrics labels use matched
  route patterns; logging redaction is bounded; large list endpoints reviewed are paginated/capped
  except the product-shape exceptions documented in §6.
- **Shutdown:** readiness flips false before cleanup; drain delay (production), scheduler stop, HTTP
  close, DB disconnect, SMTP close, log flush, force-exit timer, idempotent repeated signals.
  Existing recovery tests cover this; the memory benchmark also starts/stops a real server child via
  SIGTERM.
- **Tests/DB setup:** test database setup (`tests/db/helpers.ts`, `tests/db/global-setup.ts`) uses a
  throwaway replica set and does not leak into `server.ts` startup.

## 5. Automated tests and benchmark

### Tests added/modified

- `tests/unit/pdf-rendering.test.ts` — added concurrency cap, queue admission, overflow 503 tests with
  mocked Puppeteer; existing unconfigured 503 test retained.
- `tests/unit/cloudinary-storage.test.ts` — added upload timeout/destroy and stream-error tests;
  updated upload mocks for real stream methods.
- `tests/unit/env-schema.test.ts` — added `PDF_RENDER_CONCURRENCY` default/range tests.
- `tests/unit/observability-metrics.test.ts` — added `process_memory_usage_bytes` kind coverage.
- `tests/db/resource-boundaries.db.test.ts` — new DB tests for revenue aggregation/page bound and
  bounded stuck-lease release.

### Runtime memory benchmark

`scripts/memory-benchmark.mjs` starts a throwaway MongoDB replica set (`mongodb-memory-server`), boots
the API against it with metrics enabled, runs a warm-up workload, then a steady workload while
sampling `/metrics`; it reports request counts, statuses, and `process_memory_usage_bytes` by kind
(heap used/total, external memory, array buffers, RSS). It can also target an existing local server
with `--base-url` and custom `--paths`/`--headers`.

**Final local measurement (2026-12-20, Linux, Node `v26.15.0`, production build `dist/server.js`):**

- Command: `node scripts/memory-benchmark.mjs --entry dist/server.js --warmup 10 --seconds 60 --concurrency 10 --interval-ms 5000`
- Environment: throwaway single-node MongoDB replica set (`mongodb-memory-server` 8.2.6) on the same
  machine; `NODE_ENV=test`, `METRICS_ENABLED=true`, `LOG_LEVEL=error`, `RATE_LIMIT_MAX=1000000`,
  loopback client; benchmark process and API process share the machine, so these are local reference
  numbers rather than a production SLA.
- Workload paths: `/health/live`, `/health/ready` (real MongoDB ping + readiness checks) and
  `/api/v1/auth/leads/consent` (BFF guard, rate limiter, JSON body parsing path, DB read, timeout
  middleware, metrics). 10 concurrent workers; no forced GC.
- Requests: warm-up 4,202 requests / 10.01s (all 200); steady 40,807 requests / 60.01s (all 200);
  total 45,009 requests, 0 failures. ≈680 req/s steady.

| Metric (MiB)                    | Initial (before warm-up) | Baseline after 10s warm-up | Steady min–max | Steady net (baseline → settled) | Observation                                     |
| ------------------------------- | ------------------------ | -------------------------- | -------------- | ------------------------------- | ----------------------------------------------- |
| Heap used (`heap_used`)         | 93.7                     | 122.5                      | 86.8–122.5     | −19.1                           | sawtooth across GC cycles; no monotonic growth  |
| Heap total (`heap_total`)       | 150.3                    | 162.7                      | 159.9–167.2    | 0.0                             | flat                                            |
| External (`external`)           | 24.9                     | 78.0                       | 38.9–78.0      | −6.9                            | tracks array buffers / GC                       |
| Array buffers (`array_buffers`) | 24.4                     | 77.6                       | 38.5–77.6      | −6.9                            | sawtooth, bounded range                         |
| RSS (`rss`)                     | 250.8                    | 297.4                      | 297.4–324.4    | +24.0                           | rose to ≈321–324 MiB plateau by ~30s, then flat |

Settled sample at 60s: heap used 103.3 MiB, heap total 162.7 MiB, external 71.1 MiB, array
buffers 70.7 MiB, RSS 321.4 MiB. The steady heap slope was −31.1 KB/s and RSS reached a plateau
around 321–324 MiB for the second half of the run; array-buffer/external sawtooth is the expected
GC cycle, not an unbounded rise. A shorter 30s production-build run (19,828 steady requests, 20,481
total, 0 failures) showed the same bounded sawtooth and RSS plateau ~318–320 MiB.

This demonstrates bounded steady-state behavior under repeated health/read requests; it does not
measure authenticated writes, 10 MB uploads, Chromium rendering or production data volume. Those paths
are covered by deterministic bounds/tests (§3, §5), not by this HTTP loop.

## 6. Remaining risks, limitations and recommendations

### Product decisions required

1. **CRM board pagination:** the board still returns every lead (N-ADM-04 approved full prototype
   parity). Projection/lean reduced per-row memory, but row count grows with captured leads; add
   cursor/offset pagination when the product contract is approved.
2. **Brief list pagination:** **done 2026-12-21** — `GET /briefs` now uses the shared cursor pagination contract
   (`limit` 1–100, default 20, deterministic `createdAt`/`_id` order, `meta.cursor`) with the matching index;
   the web `PlanJourney` loads older ideas a page at a time.
3. **Base64 PDF/document responses:** documents return base64 JSON (≈1.33× PDF bytes plus JSON
   serialization). This is the approved response shape; if documents grow, a binary/streamed download
   endpoint is the next product/API decision.
4. **Upload concurrency:** each upload request holds up to 10 MB in memory during ClamAV scan and
   Cloudinary upload; the global per-IP limiter allows bursts. If upload traffic becomes large, add a
   bounded upload concurrency queue or reduce simultaneous upload allowlists after product agreement.
5. **Outbox retention:** delivered/dead-lettered rows have no retention/TTL; that is X-NOT-01 policy.
6. **`briefRetentionJob` scheduling:** **done 2026-12-21** — registered in `server-jobs.ts` (6-hourly),
   `purgeAbandoned` now bounded batches with transactions and abort-signal handling. Remaining
   product decisions (brief-list pagination, other collection retention) are listed above.

### Operational recommendations

- Set an explicit container/VPS memory ceiling and, only after a staging run with production-like data,
  set `NODE_OPTIONS=--max-old-space-size=…` below that ceiling with headroom for Chromium/ClamAV and
  OS page cache. Do not use the heap flag to hide a leak.
- Run `node scripts/memory-benchmark.mjs` against a staging build with production-like request sets
  and monitor `process_memory_usage_bytes{kind=...}` (requires `METRICS_ENABLED=true`, scraped over a
  private network).
- Review production Mongo `maxPoolSize=100` against the Atlas tier connection limit; do not raise it
  speculatively.
- Provision ClamAV per runbook (1–2 GB RAM) and account for Chromium RSS when sizing the app VPS;
  keep `PDF_RENDER_CONCURRENCY` low on a memory-constrained host.
- Watch `array_buffers`/`external` during long runs (they sawtooth with GC in local measurements) and
  alert on sustained RSS/heap growth or repeated OOM restarts rather than single samples.

### Measurement limitations

Short local runs and the default workload cannot prove the absence of every leak. The benchmark
verifies steady-state behavior under repeated HTTP health/consent requests (including DB ping, rate
limiting, JSON, metrics, and middleware) and the tests verify deterministic resource bounds; it does
not replace a staging soak test with authenticated writes, uploads, PDF rendering, or production data
volume.

## 7. Verification status

- Baseline: server `334408f`; DB suite 94 files / 2,063 tests passed; `pnpm verify` 66 files / 583 tests
  passed; all three working trees clean.
- After the implementation: results are recorded after the final run in the handoff response and
  below.

After implementation (working tree changes in this audit; final commit hash in the handoff):

- `pnpm verify` — **passed**: 66 files / **589 tests** passed (`check:types`, `typecheck`,
  `typecheck:test`, `lint`, `format:check`, and Vitest all passed). Baseline was 583; +6 new unit tests.
- `pnpm test:db` — **passed**: **95 files / 2,065 tests** passed (`EXIT:0`). Baseline was 94 files /
  2,063 tests; +1 file and +2 new DB tests. Included `resource-boundaries.db.test.ts` (new),
  `money.db.test.ts` (revenue path), `outbox*.db.test.ts` (outbox path), `crm.db.test.ts` (board path),
  and existing shutdown/recovery tests.
- `pnpm build` — **passed** (`tsc` + `tsc-alias`; used for the final benchmark entry).
- Runtime memory benchmark — **ran**, see §5; 0 request failures across 45,009 requests in the final
  60s run; steady heap/array-buffer ranges bounded and RSS plateaued; no leak claim beyond the
  measured workload.
- Not run: real Chromium render under a live browser (binary not installed locally), real Cloudinary
  upload/ClamAV scan against external services, staging soak with production-sized datasets. No
  production/staging/hosting changes were made.
