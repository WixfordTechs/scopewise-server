# Staging deployment and operations guide (Railway)

This guide prepares a controlled **staging** deployment of the three ScopeWise applications as separate
Railway services. It does not provision paid services, create domains or modify existing infrastructure.
The final hosting provider/region is still an owner decision (N-OPS-03; X-OPS-01 baseline Atlas + app
server; Singapore candidate only). Treat Railway as the deployment target for this staging setup only
after the owner approves the provider/region.

## 1. Architecture

| Service           | Repository         | Build                                                          | Start                                            | Health check (Railway)                        | Notes                                                                                             |
| ----------------- | ------------------ | -------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `scopewise-api`   | `scopewise-server` | `railway.toml`: `pnpm install --frozen-lockfile && pnpm build` | `pnpm start` (binds `PORT`, `HOST=0.0.0.0`)      | `/health/ready` (liveness `/health/live`)     | Runs scheduler jobs with MongoDB lease; one or more replicas safe for leases.                     |
| `scopewise-web`   | `scopewise-web`    | `railway.toml`: `pnpm install --frozen-lockfile && pnpm build` | `pnpm start` (`next start --port ${PORT:-5014}`) | `/api/health/ready` (liveness `/api/health`)  | Customer BFF; browser never receives `USER_BFF_SECRET`.                                           |
| `scopewise-admin` | `scopewise-admin`  | `railway.toml`: `pnpm install --frozen-lockfile && pnpm build` | `pnpm start` (`next start --port ${PORT:-5015}`) | `/api/health/ready` (liveness `/api/health`)  | Staff BFF; TOTP required in production; no mock mode.                                             |
| MongoDB           | external           | —                                                              | —                                                | —                                             | Replica set required for transactions (Atlas baseline; staging uses a separate database/project). |
| ClamAV `clamd`    | external/private   | —                                                              | —                                                | `zPING` via `/health/ready` dependency status | Required in staging for upload tests; without it production uploads fail closed with 503.         |

Service-to-service communication is server-side only:

- `scopewise-web` → `API_BASE_URL` (`https://<api-public-domain>/api/v1`) with `USER_BFF_SECRET`.
- `scopewise-admin` → `API_BASE_URL` (`https://<api-public-domain>/api/v1`) with `STAFF_BFF_SECRET`.
- Browser → each Next.js app over HTTPS only. Protected API calls go through the BFF route handlers;
  those BFFs send `X-User-Bff-Key` / `X-Staff-Bff-Key`, forwarded client IP/User-Agent headers and the
  session bearer token. Set `API_BASE_URL` to the public HTTPS API domain (production guards reject
  plain `http://` app URLs and API URLs). Do not expose the API without `TRUST_PROXY` tuned for the
  proxy chain in front of it (Railway edge = 1 hop if directly exposed behind Railway's proxy; verify
  with `docs/hosting-and-proxies.md` before trusting client-IP headers).

### Domain and CORS

Expected public origins (examples only, replace with real staging domains):

- API: `https://api-staging.example.com`
- Web: `https://staging.example.com`
- Admin: `https://admin-staging.example.com`

Set server `CORS_ORIGINS=https://staging.example.com,https://admin-staging.example.com` (explicit
HTTPS origins only; `*` is rejected and production rejects plain `http://`). Set server `WEB_APP_URL` to
the web origin and `ADMIN_APP_URL` to the admin origin; set web `WEB_APP_URL` and admin `ADMIN_APP_URL`
to their own public HTTPS origins. The state-changing request Origin check in both BFFs compares against
these exact origins.

## 2. Environment variables

### 2.1 `scopewise-server` (required in production/staging `NODE_ENV=production`)

| Class                 | Variable                                                                                | Format / example placeholder                                                     | Notes                                                                       |
| --------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Required              | `NODE_ENV`                                                                              | `production`                                                                     | Enables production guards.                                                  |
| Required              | `PORT`                                                                                  | Railway-injected                                                                 | App binds it; local default `5000` (workspace dev uses `5013`).             |
| Required              | `HOST`                                                                                  | `0.0.0.0`                                                                        | Listener bind address.                                                      |
| Required secret       | `MONGODB_URI`                                                                           | `mongodb+srv://<app-user>:<db-password>@<host>/<db>?retryWrites=true&w=majority` | Must be replica set/sharded; use separate staging DB.                       |
| Required              | `WEB_APP_URL`                                                                           | `https://staging.example.com`                                                    | Must be HTTPS in production.                                                |
| Required              | `ADMIN_APP_URL`                                                                         | `https://admin-staging.example.com`                                              | Must be HTTPS in production.                                                |
| Required              | `CORS_ORIGINS`                                                                          | `https://staging.example.com,https://admin-staging.example.com`                  | Explicit HTTPS origins; never `*`.                                          |
| Required secret       | `USER_BFF_SECRET`                                                                       | `openssl rand -base64 48`                                                        | 32+ chars; same value in `scopewise-web`.                                   |
| Required secret       | `STAFF_BFF_SECRET`                                                                      | `openssl rand -base64 48`                                                        | 32+ chars; same value in `scopewise-admin`.                                 |
| Required secret       | `STAFF_2FA_ENCRYPTION_KEY`                                                              | `openssl rand -base64 48`                                                        | 32+ chars; rotating invalidates staff TOTP enrolments.                      |
| Required secret       | `AUDIT_EMAIL_HASH_KEY`                                                                  | `openssl rand -base64 48`                                                        | 32+ chars; rotation has a permanent hash cut-over.                          |
| Required              | `STAFF_ALLOWED_EMAIL_DOMAINS`                                                           | `scopewise.app`                                                                  | Comma-separated allowed staff domains.                                      |
| Required secret       | `TURNSTILE_SECRET_KEY`                                                                  | Cloudflare Turnstile secret                                                      | Required by boot guard in production.                                       |
| Required/setting      | `TRUST_PROXY`                                                                           | `1` on Railway (verify) or explicit proxy CIDRs                                  | Do not guess; see hosting-and-proxies.                                      |
| Recommended           | `INDEX_CHECK_ON_START`                                                                  | `true` (default in production)                                                   | Fails boot when declared indexes are missing.                               |
| Optional              | `LOG_LEVEL`                                                                             | `info`                                                                           | Never `debug`/`trace` in production unless temporary.                       |
| Optional              | `RATE_LIMIT_STORE`                                                                      | `mongo` for multiple API replicas, else `memory`                                 | Use `mongo` when >1 API instance.                                           |
| Optional              | `METRICS_ENABLED`                                                                       | `false` (default in production)                                                  | Only enable behind private network.                                         |
| Optional              | `CLAMD_HOST` / `CLAMD_PORT` or `CLAMD_SOCKET`                                           | private hostname / `3310`                                                        | Never set both. Production without it answers uploads 503.                  |
| Optional secret group | `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`                  | Cloudinary credentials + `CLOUDINARY_FOLDER=scopewise-staging`                   | All-or-nothing; uploads 503 when unset. Use separate staging folder.        |
| Optional secret group | `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `EMAIL_FROM` | SMTP provider                                                                    | All-or-nothing (host/username/password); `465` requires `SMTP_SECURE=true`. |
| Optional group        | `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`                  | service-account values                                                           | All-or-nothing; push skipped when unset.                                    |
| Optional group        | `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`                                                 | provider endpoint                                                                | All-or-nothing; AI stays off when unset (X-AI-01).                          |
| Optional              | `GOOGLE_CLIENT_ID`                                                                      | Google OAuth web client id                                                       | Google sign-in 503 when unset.                                              |
| Optional              | `CHROMIUM_EXECUTABLE_PATH`                                                              | deployment Chromium path                                                         | PDF rendering 503 when unset.                                               |
| Optional              | `FILE_URL_TTL_SECONDS`                                                                  | `300`                                                                            | Signed download link lifetime (30–3600).                                    |
| Optional              | `FILE_SWEEP_INTERVAL_MS`, `MEDIA_CLEANUP_INTERVAL_MS`                                   | `6h`, `15m`                                                                      | `0` disables the job.                                                       |
| Optional              | `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX`, `REQUEST_TIMEOUT_MS`, `BODY_LIMIT`            | defaults                                                                         | Tune only with evidence.                                                    |
| Must NOT be set       | `SEED_STAFF_PASSWORD`                                                                   | —                                                                                | Developer seed only; seed command refuses production.                       |

Validate before start / after any env edit with `pnpm env:check` (it prints only safe flags, never
values) and verify `GET /health/ready` is 200.

### 2.2 `scopewise-web` (BFF)

| Class           | Variable             | Format / placeholder                            | Development                                               | Production/staging                  |
| --------------- | -------------------- | ----------------------------------------------- | --------------------------------------------------------- | ----------------------------------- |
| Required        | `API_BASE_URL`       | `https://api-staging.example.com/api/v1`        | `http://127.0.0.1:5013/api/v1` optional (demo if omitted) | Required, valid `https://` URL      |
| Required secret | `USER_BFF_SECRET`    | same 32+ char value as server `USER_BFF_SECRET` | optional                                                  | Required (32+ chars)                |
| Required        | `WEB_APP_URL`        | public web origin                               | `http://localhost:5014` default                           | Required `https://`                 |
| Optional public | `TURNSTILE_SITE_KEY` | Turnstile site key                              | optional                                                  | needed when Turnstile enabled in UI |
| Optional public | `GOOGLE_CLIENT_ID`   | same as server `GOOGLE_CLIENT_ID`               | optional                                                  | optional                            |
| Optional        | `PORT`               | Railway-injected                                | default `5014` via start script                           | Railway-injected                    |

Production fails closed: missing auth config or non-HTTPS URLs throw / `/api/health/ready` returns 503.
Only `TURNSTILE_SITE_KEY` and `GOOGLE_CLIENT_ID` are browser-visible; both BFF secrets stay server-side.

### 2.3 `scopewise-admin` (staff BFF)

| Class           | Variable              | Format / placeholder                             | Development                             | Production/staging             |
| --------------- | --------------------- | ------------------------------------------------ | --------------------------------------- | ------------------------------ |
| Required        | `API_BASE_URL`        | `https://api-staging.example.com/api/v1`         | `http://127.0.0.1:5013/api/v1` optional | Required, valid `https://` URL |
| Required secret | `STAFF_BFF_SECRET`    | same 32+ char value as server `STAFF_BFF_SECRET` | optional                                | Required (32+ chars)           |
| Required        | `ADMIN_APP_URL`       | public admin origin                              | `http://localhost:5015` default         | Required `https://`            |
| Optional public | `NEXT_PUBLIC_APP_ENV` | `production`                                     | `development`                           | `production` label             |
| Optional        | `PORT`                | Railway-injected                                 | default `5015` via start script         | Railway-injected               |

The admin app has no runtime mock switch in shipping code; production readiness returns 503 when
required configuration is missing or plain HTTP is used, and API calls fail closed with
`API_NOT_CONFIGURED` rather than falling back to mock data.

## 3. Database operational readiness

- Connection: `src/config/db.ts` connects once at boot, asserts replica-set/sharded topology in
  production, enables majority write concern in production, bounded pool (`maxPoolSize=100`,
  `waitQueueTimeoutMS=2s`, server selection 15s), `retryWrites`/`retryReads`; boot fails fast (Railway
  restart policy retries), readiness reports DB down after connection loss without killing liveness.
- Indexes: `autoIndex` is off in production. Deploy order:
  1. Provision roles/users (once, and when collections change) using `pnpm db:provision-roles` or Atlas
     custom roles per `docs/mongodb-production-setup.md`.
  2. Run `pnpm indexes:sync` as the **deploy user** (separate `MONGODB_URI`), never as the app user.
  3. Run `pnpm db:verify` with the **app user** (`indexes:check` + `audit:verify-role`).
  4. Start API; it refuses boot when indexes are missing (`INDEX_CHECK_ON_START=true`).
- Migrations: no separate migration framework; schema evolves with Mongoose models and indexes are
  additive/idempotent (`applyIndexes` never drops). Collection additions require re-running role
  provisioning; document any data migration separately before running.
- Graceful shutdown: signal flips readiness false first, production drain delay, scheduler stop awaits
  in-flight jobs, HTTP/DB/SMTP close, bounded force-exit. Liveness remains 200 while draining.
- Transactions: require replica set; production boot fails closed on standalone.

## 4. File storage and ClamAV staging

- Upload validation: 10 MB ceiling, magic-byte sniffing (PDF/Office/ZIP/images/text), extension/content
  agreement, filename contact-info rejection, private Cloudinary storage, signed short-lived links,
  project-party authorization before upload/read. Unscanned legacy rows remain `unscanned` only for old data.
- Malware scanning: `clamd` via `zINSTREAM` (`CLAMD_HOST`/`CLAMD_PORT` private service or `CLAMD_SOCKET`).
  Clean → stored private; infected → quarantined row + audit + 422, no Cloudinary bytes; unavailable or
  unconfigured in production → 503 and nothing stored. Development/test uses EICAR-only scanner.
- Staging provisioning requirement (external, not automated here): run a private `clamd` service with
  fresh signature database (`freshclam` scheduled) reachable only by the API service; set
  `CLAMD_HOST`/`CLAMD_PORT` (or socket) and verify:
  - `GET /health/ready` reports `dependencies.malwareScanner: "healthy"` (uses `zPING`, no file scan);
  - a normal upload succeeds and returns `scan: "clean"`;
  - a test with the EICAR signature is quarantined and returns 422;
  - stopping `clamd` makes upload return 503 and nothing is stored (never marked clean);
  - `/health/ready` reports `malwareScanner: "unavailable"` but core readiness stays 200 because this is
    an optional subsystem (uploads are still fail-closed).
- Cloudinary staging should use a separate `CLOUDINARY_FOLDER` (e.g. `scopewise-staging`) so cleanup or
  migration tests cannot delete production assets.

## 5. Observability and health probes

- Structured Pino JSON logs with request correlation id (`X-Request-Id` echoed), redaction of tokens,
  cookies, secrets, passwords and request query strings. Logger redaction rules: `docs/logging-and-redaction.md`.
- Unexpected-error tracking hook: `src/shared/errors/error-reporter.ts` is a provider-neutral no-op by
  default; `ErrorMiddleware` passes only bounded fields (`code`, `statusCode`, `requestId`, method, route
  pattern, environment, timestamp) — no vendor is installed until approved (X-OPS-01/INF-09).
- Server health:
  - `GET /health/live` → 200 process alive, no dependencies.
  - `GET /health/ready` (alias `/health`) → 200 only when startup complete, not shutting down, MongoDB
    ping up and scheduler started; otherwise 503. Reports optional dependencies `notifications`,
    `storage`, `malwareScanner` as `healthy`/`unavailable`/`not_configured` without blocking readiness.
  - Railway checks `/health/ready`; if DB/indexes/config are wrong the deployment does not receive traffic.
  - `/metrics` and `/docs` are off in production unless `METRICS_ENABLED=true` behind a private network.
- Web/admin health: `/api/health` liveness (process only) and `/api/health/ready` configuration readiness
  (production fails closed with 503, no secret values in body).
- Background jobs: scheduler leases through MongoDB; `/metrics` exposes job success/retry/lease/last-success
  counters and outbox backlog; `pnpm outbox:status` is the read-only inspection CLI.
- Operational diagnostics: `pnpm smoke:health <url>`, `pnpm env:check`, `pnpm indexes:check`,
  `pnpm db:verify`, `pnpm outbox:status`. Never print secret values in incident notes.

## 6. Invite-only staging setup sequence

1. Owner approves hosting provider/region and staging domain names (N-OPS-03). Create separate Railway
   staging services for API, web, admin; do not reuse production variables.
2. Create separate staging MongoDB replica set/database with staging roles/users; set app/deploy URIs.
3. Provision staging ClamAV privately (see §4) and staging Cloudinary folder / SMTP / Turnstile / Google
   credentials (only if those flows are in the staging test scope).
4. Set environment variables in Railway for each service with placeholders replaced by real staging
   values; set `NODE_ENV=production` on all three, `TRUST_PROXY` after verifying proxy hops, HTTPS app
   URLs and explicit CORS origins. Generate fresh staging secrets; never copy production secrets.
5. Run database initialization:
   - deploy user: `MONGODB_URI=<deploy-uri> pnpm indexes:sync`;
   - app user: `MONGODB_URI=<app-uri> pnpm db:verify`.
6. Deploy API first and verify `/health/live` + `/health/ready` (database up, scheduler healthy,
   storage/malwareScanner status as expected).
7. Deploy web and admin, verify `/api/health` and `/api/health/ready`; confirm admin sign-in works only
   over HTTPS with TOTP enrolment/verification.
8. Seed staging staff via `pnpm seed:staff` with `SEED_STAFF_PASSWORD` provided only for that one command
   (never stored in Railway), then remove the variable. Seed legal/estimation/demo data only as needed
   for staging; do not seed production.
9. Run the staging checklist in `docs/staging-readiness-checklist.md`.

## 7. Staging readiness checklist

- [ ] Build passes for all three (`pnpm build` / `pnpm verify`), Node 22/24, lockfiles frozen.
- [ ] `pnpm env:check` passes with production env; no `SEED_STAFF_PASSWORD`; secrets injected by platform.
- [ ] Staging DB initialized with separate roles; `indexes:check` and `audit:verify-role` pass.
- [ ] API `/health/live` 200; `/health/ready` 200 with `database: up`, `scheduler: healthy`,
      `notifications: healthy` (outbox worker registered), `storage`/`malwareScanner` expected.
- [ ] Web/admin `/api/health` 200 and `/api/health/ready` 200.
- [ ] Admin authentication: staff sign-in, 2FA enrolment/verification, wrong password denied,
      suspended staff denied, sign-out clears cookie; session cookie is `__Host-` on HTTPS and
      SameSite=Strict.
- [ ] Customer authentication: signup with Turnstile (if configured), email verification/reset flow,
      Google sign-in if configured, sign-in/out, expired session handling.
- [ ] Agency authentication: agency account sign-in and agency-only views; role boundaries enforced.
- [ ] Core marketplace journey: client brief → estimate snapshot (server authoritative) → publish →
      agency bid/quote → shortlist/connect/hire → project appears on both sides.
- [ ] Quote and agreement workflow: accept quote, create agreement, milestones/tasks, change request,
      invalid transition rejected, audit events written.
- [ ] Document upload/download: clean upload stored private with signed expiring link; only project
      parties can read (stranger gets 404); infected EICAR quarantined 422/no bytes; scanner down returns
      503; download link expires.
- [ ] Notification behaviour: in-app notices list/read, preferences save/history, email outbox delivers
      when SMTP configured (or gracefully disabled with visible warning), no emails in logs.
- [ ] Consultation workflow: request/accept/complete states and role permissions.
- [ ] Error monitoring/diagnostics: request id in error envelope; structured logs redacted; `/metrics`
      protected/off; no secrets in health/log/response bodies; `pnpm outbox:status` works read-only.
- [ ] Rollback procedure rehearsed/documented (see §8).
- [ ] Backup/restore drill is listed as a separate external requirement (`docs/backup-and-recovery.md`).

## 8. Rollback procedure

1. Identify the last known-good Railway deployment for each service and use Railway's rollback/redeploy
   with the previous build; keep API/web/admin versions compatible (API is additive; deploy API first,
   then web/admin; rollback web/admin first then API if needed).
2. Indexes are additive and never dropped by `applyIndexes`; do not manually drop indexes on rollback.
   If a new release required a forward-compatible data migration, follow its recorded rollback notes.
3. Confirm `/health/live` + `/health/ready` on all services and run the staging smoke path
   (`pnpm smoke:health`, sign-in, one project read) after rollback.
4. If a secret was rotated incorrectly, restore the previous secret on both sides (API+BFF) in one deploy
   window and verify auth; record the incident and rotation.
5. Never roll back by restoring a production database snapshot unless the recovery procedure in
   `docs/backup-and-recovery.md` is followed and approved.

## 9. Known external actions required before real staging deployment

- Owner approval of Railway + region/provider (N-OPS-03; X-OPS-01 baseline Atlas + app host).
- Real staging domains, DNS, TLS certificates and `CORS_ORIGINS`/app URL values.
- Atlas staging cluster/backup setup, separate secrets, and a completed restore drill (M16-T10).
- Private ClamAV service + freshclam signatures in staging (X-FILE-01).
- Turnstile/Google/SMTP/Cloudinary staging credentials if those flows are in scope.
- External penetration test and deployed-BFF CSRF review (M16-T07/R8-04).
