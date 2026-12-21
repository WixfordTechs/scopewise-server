# Memory hardening follow-up — upload concurrency, real Chromium stress, database growth review

Date: 2026-12-20. Baseline server commit: `f0adbf1` (branch `mahin`). Web `86c8191` and admin
`0fcabb4` were verified unchanged and not modified.

This follow-up closes the two engineering gaps left by the memory audit: bounded upload-processing
concurrency and real Chromium/PDF stress verification. It also reviews database growth risks without
inventing retention or pagination policy.

## 1. Repository preflight

| Repository         | Branch  | Initial HEAD | Working tree | Ahead/behind |
| ------------------ | ------- | ------------ | ------------ | ------------ |
| `scopewise-server` | `mahin` | `f0adbf1`    | clean        | ahead 18     |
| `scopewise-web`    | `mahin` | `86c8191`    | clean        | ahead 17     |
| `scopewise-admin`  | `mahin` | `0fcabb4`    | clean        | ahead 12     |

Preflight matched the expected baseline. All changes are confined to `scopewise-server`.

## 2. Upload concurrency protection

### Design

- **Configuration:** `UPLOAD_CONCURRENCY` in `src/config/env/schema.ts`, default `4`, strict integer
  range `1–16` (invalid values such as `0`, `17`, `2.5`, `abc` fail boot instead of disabling the
  bound). Documented in `.env.example`, `README.md`, `docs/environment-and-secrets.md`.
- **Gate:** `src/shared/media/upload-concurrency.middleware.ts` (`UploadConcurrencyGate` /
  `requireUploadSlot()`), mounted on both memory-intensive upload routes **after authentication and
  before `express.raw` body buffering**:
  - `POST /api/v1/auth/profile/media/:purpose` (`src/modules/user-auth/routes/user-auth.routes.ts`)
  - `POST /api/v1/auth/market/projects/:id/files` (`src/modules/marketplace/routes/market.customer.routes.ts`)
- **No waiting queue:** admission is immediate. A queue would retain request/buffer references and make
  overload timing-dependent, so excess work is rejected before the body is read.
- **Overload response:** deterministic `503 SERVICE_UNAVAILABLE` error envelope with
  `Retry-After: 1` header (`upload_retry_after_seconds`). The rejected request never reaches ClamAV,
  Cloudinary, or body buffering (`tests/db/upload-concurrency.db.test.ts` asserts scanner/storage call
  counts do not change).
- **Slot lifetime:** holds one slot from admission until the response emits `finish`, `close`, or
  `error`, or the request emits `aborted`. Release is idempotent (single-release guard) and removes
  all listeners. Already-closed/aborted requests never acquire a slot.
- **No retained content:** the gate stores only an integer count and response/request event listeners;
  it never stores request bodies, filenames, URLs, or request objects in a queue.
- **Metrics (bounded cardinality, label-free apart from the registry-wide `service` label):**
  - `upload_active_operations` gauge
  - `upload_concurrency_rejections_total` counter

### Cleanup across paths

| Path                                    | Behavior                                                                    | Test coverage                                            |
| --------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------- |
| Success                                 | Response `finish` releases slot; next upload accepted                       | `upload-concurrency.db.test.ts` (route + project route)  |
| Validation failure (400)                | Error response finish releases slot                                         | same (bad extension)                                     |
| Scanner failure (503)                   | Rejected promise → 503 → release                                            | same, repeated 8×                                        |
| Storage failure (503)                   | Rejected promise → 503 → release                                            | same, repeated 5×                                        |
| Request timeout (503 `REQUEST_TIMEOUT`) | Timeout middleware responds → `finish` releases slot; next request accepted | same via `RequestTimeoutMiddleware` mini app             |
| Client disconnect during upload         | Socket destroy → `req aborted`/`res close` releases slot                    | same, real HTTP server aborting two 1 MB partial uploads |
| Unexpected route exception (500)        | Error middleware responds → release                                         | same mini app `/boom`                                    |
| Repeated failures                       | Active gauge returns to `0` after each; both slots usable afterward         | same                                                     |
| Slot admission race                     | Already-aborted/closed request does not reserve a slot; idempotent release  | implemented in middleware; covered by disconnect test    |

### Upload test results (deterministic/integration)

- `pnpm exec vitest run --config vitest.db.config.ts tests/db/files.db.test.ts tests/db/profile-media.db.test.ts tests/db/upload-concurrency.db.test.ts`
  — **17 tests passed** (3 files, 40.70s): existing file/profile upload suites + 5 new gate tests.
- Unit configuration/metrics tests: `tests/unit/env-schema.test.ts`,
  `tests/unit/observability-metrics.test.ts`, `tests/unit/pdf-rendering.test.ts`,
  `tests/unit/cloudinary-storage.test.ts` — **64 tests passed** (4 files, 4.17s).

## 3. Real Chromium/PDF rendering stress verification

### Prerequisite and command

- Chromium **is available** locally:
  `/home/mahin/.cache/ms-playwright/chromium-1259/chrome-linux64/chrome`
  (`Google Chrome for Testing 160.0.8195.19`).
- Script: `scripts/pdf-stress.mjs` (`pnpm pdf:stress` builds `dist` then runs it). It imports the
  application's real compiled `dist/src/shared/pdf/chromium.js` `renderPdf` and the actual templates:
  `scopePackHtml`, `srsHtml`, `estimateHtml`, `invoiceHtml`.
- Environment: Linux, Node `v26.15.0`, `NODE_ENV=test`, `LOG_LEVEL=silent`,
  `PDF_RENDER_CONCURRENCY=2` (queue bound = concurrency × 4 = 8). Memory sampled from
  `/metrics` `process_memory_usage_bytes`; browser processes counted by scanning Linux `/proc` for
  processes whose executable (`argv[0]`) is the Chromium binary or its helper in the same directory.
  Real rendering failures are induced with a page that executes `window.close()` (frame detach error),
  then a successful render follows each failure batch.
- If Chromium or `dist` is missing, the script exits `2` with an explicit
  `missingPrerequisite` report and does not claim pass.

### Workload (final long run)

Command:

```bash
CHROMIUM_EXECUTABLE_PATH=/home/mahin/.cache/ms-playwright/chromium-1259/chrome-linux64/chrome \
  node scripts/pdf-stress.mjs --concurrency 2 --warmup-batches 2 --below-batches 2 --at-batches 2 \
  --above-batches 8 --overflow-batches 4 --failure-batches 4 --interval-ms 200 \
  --output /tmp/sw-pdf-stress-long.json
```

| Phase                                           | Batches | Attempts | Successes | Real render failures | Queue-overflow rejections |
| ----------------------------------------------- | ------: | -------: | --------: | -------------------: | ------------------------: |
| Warm-up (2 concurrent)                          |       2 |        4 |         4 |                    0 |                         0 |
| Below limit (1 concurrent)                      |       2 |        2 |         2 |                    0 |                         0 |
| At limit (2 concurrent)                         |       2 |        4 |         4 |                    0 |                         0 |
| Above limit (6 concurrent: 2 active + 4 queued) |       8 |       48 |        48 |                    0 |                         0 |
| Queue overflow (12 concurrent)                  |       4 |       48 |        40 |                    0 |                         8 |
| Forced render failures (3 concurrent)           |       4 |       12 |         0 |                   12 |                         0 |
| Post-failure success                            |       4 |        4 |         4 |                    0 |                         0 |
| **Total**                                       |         |  **122** |   **102** |               **12** |                     **8** |

All 102 successful PDFs validated with `%PDF-` header and >500 bytes (5,342,088 bytes total).
Steady observed duration: **122.18s**; steady throughput: **0.80 successful PDFs/s** at concurrency 2.

### Assertions and observations

| Check                                                           | Observed                    | Result                   |
| --------------------------------------------------------------- | --------------------------- | ------------------------ |
| Max active renders ≤ configured concurrency (2)                 | 2                           | pass                     |
| Max queue depth ≤ bound (8)                                     | 8                           | pass                     |
| Queue-overflow rejections match metric delta and expected count | 8 = 8 = 8                   | pass                     |
| Final active renders / queue depth                              | 0 / 0                       | pass                     |
| Chromium processes after every batch settle                     | 0 (settle poll)             | pass                     |
| Max Chromium processes during active waves                      | 26 (browser + helpers)      | expected while rendering |
| Final Chromium processes                                        | 0                           | pass                     |
| Failure paths released slots and following success rendered     | 4/4 post-failure successes  | pass                     |
| Script exit                                                     | `0` (all assertions passed) | pass                     |

### Memory measurements (MiB)

Baseline is after warm-up (4 renders, settled). Steady samples include in-flight peaks and settled
points across the 122s run (362 samples at 200ms; no forced GC).

| Metric        | Baseline | Steady min–max | Final | Net (baseline→final) |
| ------------- | -------: | -------------: | ----: | -------------------: |
| Heap used     |     32.2 |      21.6–63.0 |  27.2 |                 +5.3 |
| Heap total    |     40.5 |      38.0–92.3 |  44.3 |                 +2.8 |
| External      |      5.6 |       4.7–10.2 |   5.4 |                 +0.6 |
| Array buffers |      5.2 |        4.4–9.5 |   5.1 |                 +0.6 |
| RSS           |    118.0 |    112.4–177.7 | 118.9 |                 +0.4 |

Behavior: RSS/heap climbed during the first ~70s as Chromium/CDP activity expanded the V8 heap
(peak heap total ≈92 MiB, RSS ≈178 MiB), then GC/cleanup brought RSS back to ≈114–119 MiB in the
final quarter; final heap/RSS are within ~1–5 MiB of baseline. Browser processes returned to 0 after
every batch and no accumulation occurred. The result demonstrates bounded, non-accumulating behavior
over 122 repeated concurrent real renders; it is not a universal RSS ceiling.

## 4. Database growth risk review

No deletion policy, TTL, cleanup job registration, or pagination contract was invented or changed.
Existing approved cleanups/TTLs remain as-is.

| Collection                                                                                                                   | Growth behavior                                                                                                                                                            | Existing indexes/cleanup                                                                                                                                                                                 | Node memory/result-set consequence                                                                                         | Decision required                                               |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `outbox_events`                                                                                                              | Unbounded rows over time: `delivered` and dead-lettered `failed` rows are never removed                                                                                    | `eventId` unique, `dedupeKey` unique sparse, `{status, nextAttemptAt, createdAt}`; atomic claim loop caps at 100 rows per call (worker batch 20), per-event 30s timeout, stuck release ≤200 rows; no TTL | Pending backlog is bounded by batch claims; delivered/failed history grows on disk only (not loaded by normal reads)       | X-NOT-01 outbox retention duration/deletion policy              |
| `briefs`                                                                                                                     | Open drafts capped at 20 per user (`brief_max_open_drafts`); submitted briefs accumulate; abandoned drafts purged by registered 6-hourly job (batched 100 per transaction) | `{userId, createdAt:-1, _id:-1}`, `{status, purgeAfter:1}`                                                                                                                                               | `GET /briefs` uses cursor pagination (limit 1–100, default 20, `meta.cursor`); no unbounded per-user result set            | Resolved 2026-12-21: list paged; retention policy remains DS-11 |
| `crm_leads`                                                                                                                  | Unbounded overall; embedded `messages`/`tasks`/`timeline` capped at 200 each; every quick-estimate/lead capture can add rows                                               | partial unique `{kind,email}` for open leads; `{lastActivityAt:-1}`                                                                                                                                      | CRM board `snapshot` returns all leads (projection/lean removed message bodies and query hydration); row count still grows | N-ADM-04 CRM pagination/board contract decision                 |
| `audit_events`                                                                                                               | Append-only, no deletion or retention sweep                                                                                                                                | `{createdAt:-1}`, `{createdAt:-1,_id:-1}`, `{event,createdAt}`, `{actorId,createdAt}`, `{targetId,createdAt}`, sparse `{actorEmailHash,createdAt}`; reads cursor-paginated max 100                       | Reads bounded; disk grows indefinitely                                                                                     | Legal/audit retention policy decision                           |
| `user_notifications` / `staff_notifications`                                                                                 | One row per notification event, no deletion policy                                                                                                                         | user: `{userId,createdAt,_id}`, `{userId,readAt}`, sparse unique `sourceEventId`; staff: recipient index + cursor reads                                                                                  | Feed endpoints paginate/limit (30 user, max 100 staff); no full-table reads                                                | X-NOT-01 notification retention/deletion policy                 |
| `messages` / `message_threads`                                                                                               | Append-only per project/agency conversation                                                                                                                                | `{projectId,agencyId,createdAt,_id}`; threads `{projectId,agencyId}` unique, `{clientId/agencyId,lastAt}`                                                                                                | Conversation reads are cursor-paginated bounded by request limit                                                           | Message retention policy decision                               |
| `money_ledger_entries`                                                                                                       | Append-only double-entry ledger (model hooks reject updates/deletes); never deleted                                                                                        | `{txKey,line}` unique, `{account,postedAt}`, `{partyId,account}`, `{refType,refId}`; revenue uses aggregation + newest-50 page                                                                           | No full-ledger reads in revenue view; financial history still grows                                                        | Financial/legal record retention policy (no deletion approved)  |
| `estimate_snapshots`                                                                                                         | New snapshot per estimate issue; superseded rows retained                                                                                                                  | unique `{briefId,number}`, partial unique current per brief; `expiresAt` exists but **no TTL index**                                                                                                     | Snapshot reads are per brief; no large scans found                                                                         | Approved retention policy before any deletion/TTL               |
| Other append-like stores (`ai_usage`, `ai_evaluations`, `reviews`, `verification_notes`, `project_activity`, `quotes`, etc.) | Grow with product activity; some admin reads are bounded/paginated                                                                                                         | Model-specific indexes; no general cleanup policy                                                                                                                                                        | Reviewed reads are bounded; no new cleanup invented                                                                        | Product/legal retention decisions if needed                     |

Existing **approved and active** cleanup/TTL mechanisms verified:

- TTL indexes (`expireAfterSeconds: 0`): user sessions, user tokens, user login attempts, user
  verification codes (`purgeAt`), staff sessions, staff login attempts, staff 2FA challenges,
  idempotency records, rate limits; staff tokens use the approved 7-day
  `staff_token_retention_seconds` TTL.
- Registered background jobs (`server.ts`): `media-cleanup` (deleting tombstones after 5 minutes,
  batch 100), `file-sweep` (orphans after 7 days, quarantine rows after 30 days, approved
  N-FILE-01, batch 100), `user-erasure` (14-day deletion grace, batch 50), `money-daily`,
  `staff-invite-expiry`, `outbox-delivery`.
- `brief-retention`: **registered 2026-12-21** in `server-jobs.ts` (6-hourly); `purgeAbandoned` runs in
  bounded transactional batches of 100 and honours the scheduler abort signal (DS-11 12-month rule).

**Changes implemented from this review:** none beyond the upload/PDF work. Existing bounded reads
and cleanup guards are sufficient for safe growth handling; the remaining growth is policy-owned
data that must not be deleted or paginated without approval.

## 5. Metrics and observability

Added to the existing single Prometheus registry (`src/middleware/metrics.middleware.ts`):

- `upload_active_operations` (gauge)
- `upload_concurrency_rejections_total` (counter)
- `pdf_active_renders` (gauge)
- `pdf_render_queue_depth` (gauge)
- `pdf_render_queue_rejections_total` (counter)

All are bounded-cardinality and carry no user/file/URL/request labels (the registry's existing
global `service` label applies). Existing `process_memory_usage_bytes{kind=...}` from the previous
sprint is reused by the PDF stress script. Metric updates/cleanup are covered by
`tests/unit/observability-metrics.test.ts`, `tests/unit/pdf-rendering.test.ts`, and
`tests/db/upload-concurrency.db.test.ts`.

## 6. Remaining risks and unverified scenarios

- Upload gate protects both HTTP upload routes before body buffering; direct in-process service calls
  (tests/internal code) do not pass through it. A timed-out/disconnected upload releases its admission
  slot on response termination; the underlying bounded ClamAV/Cloudinary operation still finishes or
  times out on its own (no cancellation signal was added to change storage-provider behavior).
- Real Chromium stress was run locally with a single Chromium binary and local filesystem; it did not
  cover multi-instance or production-sized PDFs/concurrent authenticated traffic.
- Database growth items above remain unresolved by design (policy decisions); no TTL/pagination/
  retention changes were invented.
- Real Cloudinary/ClamAV external integration, staging soak, and production memory limits remain
  environment/ops tasks from the previous audit.

## 7. Verification results

- `pnpm verify` — **passed**: 66 files / **591 tests** passed (32.89s); includes `check:types`,
  `typecheck`, `typecheck:test`, `lint`, `format:check` and unit/integration Vitest. Previous baseline
  was 66 / 589 (+2 unit tests).
- `pnpm test:db` — **passed**: **96 files / 2,070 tests** passed, `EXIT:0`, 1067.60s. Previous baseline
  was 95 / 2,065 (+1 file / +5 tests). This includes the new upload-concurrency integration file,
  existing `files.db.test.ts` / `profile-media.db.test.ts`, migration, index, shutdown/recovery and
  all other database suites.
- `pnpm exec vitest run --config vitest.db.config.ts tests/db/upload-concurrency.db.test.ts` —
  **5 tests passed** after the final test-file typing/lint adjustment.
- `pnpm build` — **passed** (`tsc` + `tsc-alias`); used by the real PDF stress run.
- Real Chromium stress (long run command in §3) — **exit 0**, all assertions passed: 122 attempts,
  102 validated PDFs, 12 forced rendering failures, 8 overflow rejections; max active 2, max queue 8,
  max Chromium processes 26, final active/queue/processes 0; observed memory behavior summarized in §3.
- Missing-prerequisite behavior verified: `CHROMIUM_EXECUTABLE_PATH=/nonexistent/chrome node
scripts/pdf-stress.mjs` exits `2` with `missingPrerequisite: "CHROMIUM_EXECUTABLE_PATH"` and does
  not claim a pass.
- Not run: real Cloudinary/ClamAV external endpoints (unit/mocked integration coverage only),
  staging/production soak, multi-instance Chromium, or production infrastructure changes. No web or
  admin changes were made.
