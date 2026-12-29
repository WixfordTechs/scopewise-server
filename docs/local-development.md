# ScopeWise — Local Development Workflow

> Established by M0-T07 on 2026-12-10 (`scopewise-server` `ea6ed50`, `scopewise-admin` `808fa2b`, `scopewise-web` `607efdb`).
> Companion to [`engineering-conventions.md`](engineering-conventions.md). Master plan: `../../BACKEND_IMPLEMENTATION_PLAN.md`.
>
> **Legend:** ✅ executed and passed on 2026-12-10 · 👁 inspected only (not run) · 🚫 needs infrastructure/approval not available · ○ optional.

## 1. What you can and cannot run locally

| Fact (verified 2026-12-10)                                                                                                    | Evidence                                   |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| The backend exposes only `/health`, `/health/live`, `/health/ready` (+ `/metrics`, `/docs*` when `METRICS_ENABLED`)           | ✅ booted `dist/server.js`: all return 200 |
| `/api/v1` is empty: `GET /api/v1` → `404 ROUTE_NOT_FOUND`; OpenAPI documents 2 paths                                          | ✅ curl; `docs/openapi.json`               |
| Admin: 21 of 21 `api/repository.ts` adapters return `API_NOT_CONFIGURED`; with `USE_MOCK_DATA` the UI runs on mock data       | M0-T04 (grep + 72 e2e passing)             |
| Web: local prototype only — no `fetch`, storage or network calls in `src/`                                                    | M0-T04                                     |
| **Neither frontend calls the backend, so you do not need the backend to work on admin or web.** No integrated product exists. | M0-T04                                     |

## 2. Prerequisites

| Requirement | Value                                                                                    | Source                             |
| ----------- | ---------------------------------------------------------------------------------------- | ---------------------------------- |
| Node.js     | `>=22 <25` (server `.nvmrc` = 24; admin/web CI use 24). **This machine: v24.22.2**       | `package.json` `engines`, `.nvmrc` |
| pnpm        | `packageManager: pnpm@12.26.0` in all three repos. **This machine: 12.26.0**             | `package.json`                     |
| Git         | any recent                                                                               | —                                  |
| MongoDB     | server only, for a real boot: `MONGODB_URI` required. Production requires a replica set. | `src/config/env/schema.ts`, README |

The server's `.env` on this machine points `MONGODB_URI` at a **remote cluster** (value not recorded here). A local `mongod` also listens on `127.0.0.1:27017`. `mongosh` and `docker` binaries are installed; none was used.

## 3. Repository overview and ports

| Repo               | Role          | Dev command                              | Port (source)                                                          |
| ------------------ | ------------- | ---------------------------------------- | ---------------------------------------------------------------------- |
| `scopewise-server` | API           | `pnpm dev` (`node --watch --import tsx`) | `PORT` from `.env` (`.env.example`/README say 5000; this machine 5013) |
| `scopewise-web`    | public site   | `pnpm dev` → `next dev --port 5014`      | 5014, pinned in the script                                             |
| `scopewise-admin`  | staff console | `pnpm dev` → `next dev --port 5015`      | 5015, pinned in the script                                             |

⚠ **Discrepancy (recorded, not resolved):** the server README example uses port 5000 and `smoke:health` defaults to `http://127.0.0.1:3000`; the workspace launcher expects 5013. Use `PORT` in your `.env` and pass the URL to the smoke script explicitly (§8).

## 4. Initial setup

```bash
cd scopewise-server && pnpm install --frozen-lockfile     # 👁 (deps already installed here)
cd ../scopewise-admin && pnpm install --frozen-lockfile   # 👁
cd ../scopewise-web   && pnpm install --frozen-lockfile   # 👁
```

Never delete or relink `node_modules` as a first fix (§11). Installs were **not** run for this task; the existing trees (pnpm symlinks into `.pnpm/`) work.

### Environment files

| Repo   | File                                                                                                          | Notes                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| server | `cp .env.example .env`, then set `MONGODB_URI`                                                                | `.env` is git-ignored. Validated by Zod at import; the process exits listing bad keys. 👁 |
| admin  | `.env.example` keys: `NEXT_PUBLIC_APP_ENV`, `API_BASE_URL`, `USE_MOCK_DATA`; no `.env` exists on this machine | `USE_MOCK_DATA` must never be enabled in production (env guard). Server-only module. 👁   |
| web    | none (no `.env.example`, no `.env`)                                                                           | no environment variables are used                                                        |

Server variable groups (names only): `NODE_ENV, PORT, HOST, MONGODB_URI, LOG_LEVEL, CORS_ORIGINS, REQUEST_TIMEOUT_MS, RATE_LIMIT_*, BODY_LIMIT, TRUST_PROXY`; optional all-or-nothing groups `SMTP_*`/`EMAIL_FROM`, `CLOUDINARY_*`, `FIREBASE_*`; `AI_*` appear in `.env.example` but are **not** read by the schema. Optional groups left unset leave those services disabled (503 on use).

## 5. Starting each repo

### 5.1 Backend

```bash
cd scopewise-server
pnpm dev                 # 👁 watch mode, reads .env
pnpm build && pnpm start # ✅ build ~13 s; start ran `node dist/server.js` with env supplied inline
```

✅ Verified boot: `PORT=5099 MONGODB_URI=mongodb://127.0.0.1:27017/<scratch-name> node dist/server.js` logged `mongodb connected`, then `/health`, `/health/live`, `/health/ready` and `/docs/openapi.json` returned 200 and `/metrics` returned Prometheus text. The instance used a scratch database name, was stopped by its own `timeout`, and no data was written by the application code (only connection and health probes).
With an unreachable Mongo the server logs `failed to establish mongodb connection`, exits with code 1 and never listens (✅ reproduced).

### 5.2 Admin

```bash
cd scopewise-admin
pnpm dev     # → http://localhost:5015   (✅ started by Playwright's webServer during the 72-test e2e run)
```

Set `USE_MOCK_DATA` for data (see `.env.example`); without it the adapters return `API_NOT_CONFIGURED`. `next.config.ts` whitelists the project tunnel hostname in `allowedDevOrigins`.

### 5.3 Public web

```bash
cd scopewise-web
pnpm dev     # → http://localhost:5014   (✅ started by Playwright during the 64-test e2e run)
```

### 5.4 All three together

Backend is independent of the frontends, so any order works; start the backend first only if you want to inspect `/health`.

- **Manual:** three terminals, one `pnpm dev` per repo.
- **Workspace launcher (outside git, at `ScopeWise/start_server.sh`):** `./start_server.sh --check` ✅ (read-only; reported api/web/admin `down`, MongoDB `remote (cluster)`), `./start_server.sh` 👁 starts all three, `./stop_server.sh` 👁 stops all three, including ones it merely reused — **do not run it casually if you started servers by hand**. Logs go to `ScopeWise/.logs/`. The launcher is not versioned (root is not a git repo).

## 6. Quality, test and build commands

| Purpose              | server                               | admin / web                                 | Status                                                                                   |
| -------------------- | ------------------------------------ | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Typecheck            | `pnpm typecheck`                     | `pnpm typecheck`                            | ✅ M0-T03/T04 baselines, 2026-12-10                                                      |
| Lint                 | `pnpm lint`                          | `pnpm lint`                                 | ✅                                                                                       |
| Format check / write | `pnpm format:check` / `pnpm format`  | same                                        | ✅ check; 👁 write                                                                        |
| Unit tests           | `pnpm test` (12 files / 133 tests)   | `pnpm test` (admin 366, web 76 tests)       | ✅                                                                                       |
| Build                | `pnpm build` → `dist/` (46 JS files) | `pnpm build`                                | ✅                                                                                       |
| Everything           | `pnpm verify`                        | `pnpm verify`                               | 👁 composed of the ✅ steps (server's `verify` also runs `check:types`, `typecheck:test`) |
| E2E                  | none                                 | `pnpm e2e` (Playwright, Chromium, 1 worker) | ✅ admin 72/72 (11.8 min), web 64/64 (7.3 min)                                           |
| Coverage             | `pnpm test:coverage`                 | `pnpm test:coverage` (web)                  | 👁                                                                                        |

Browsers for Playwright must already be installed (`pnpm exec playwright install chromium`, ○, not run). E2E starts `pnpm dev` itself and **reuses** a server already on 5014/5015 (`reuseExistingServer` outside CI), so a stale dev server will be tested instead of fresh code.

`pnpm test` never connects to MongoDB. `pnpm test:db` (✅ 2026-12-29: **98 files / 2104 tests passed**, 16m58s, 0 Mongoose warnings) starts its own throwaway single-node **replica set** on a random 127.0.0.1 port with a temporary data directory — it never touches your MongoDB or `MONGODB_URI`. The first run downloads a mongod binary (≈90 MB); set `MONGOMS_SYSTEM_BINARY` or `MONGOMS_DOWNLOAD_DIR` to reuse a local one. Test files live in `tests/db/*.db.test.ts`.

**Spike suite — `pnpm test:db:spike`.** Investigations that need MongoDB _test commands_ (fail points such as `failCommand`, enabled with `--setParameter enableTestCommands=1`) or killable child processes live in `tests/db/spike/` and run **only** through this command, using `vitest.db.spike.config.ts`. `pnpm test:db` excludes that directory and never depends on fail points. Requirements: MongoDB **8.x** (`MONGOMS_VERSION`, default 8.2.6) started as a **replica set** by the spike file itself (single node, random 127.0.0.1 port, never port 27017). Each spike file runs a preflight (8.x, replica set, `failCommand` available) and fails with a `PREFLIGHT:` message otherwise. Cleanup is deterministic: spawned child processes are SIGKILLed and server-side orphan sessions are `killSessions`-ed in `afterAll`. Spike results are investigation evidence, not product guarantees; see `IDEMPOTENCY_ARCHITECTURE_PROPOSAL_2026-12-14.md` §16.

## 7. OpenAPI

```bash
cd scopewise-server
pnpm openapi:generate    # ✅ writes docs/openapi.json; output byte-identical to the committed file
git diff --exit-code docs/openapi.json   # what CI checks
```

Commit regenerated output with the change that caused it. At runtime the spec is also served at `/docs/openapi.json` when `METRICS_ENABLED` is on.

## 8. Backend health inspection

```bash
curl -s localhost:$PORT/health/live      # ✅ {"success":true,...,"data":{"status":"ok","uptimeSeconds":N}}
curl -s localhost:$PORT/health/ready     # ✅ 200 with database "up"; 503 when Mongo is down (👁 from tests)
SMOKE_BASE_URL=http://127.0.0.1:$PORT pnpm smoke:health   # ✅ "all 2 probes passed"
```

Without `SMOKE_BASE_URL` (or an argument) the smoke script probes port **3000** and fails (✅ reproduced).

## 9. Production builds locally

`pnpm build` then `pnpm start` in each repo (admin/web start on 5015/5014). The launcher's `--prod` mode does the same for all three. 👁 (admin/web `start` not run in this task; their `build` is ✅).

## 10. Debugging

- Server logs are pino JSON (pretty-printed outside production); raise detail with `LOG_LEVEL=debug`. Every response carries a request id (`X-Request-Id`), also in error bodies — quote it when investigating.
- `/metrics` (Prometheus) is available only with `METRICS_ENABLED`.
- Next.js dev overlays and `ScopeWise/.logs/*.log` (launcher runs only).
- Next.js here has breaking changes: read `node_modules/next/dist/docs/` before changing Next APIs.

## 11. Troubleshooting (evidence-backed only)

| Symptom                                                | Verified cause / diagnosis                                                                                                           | Safe action                                                                                                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server exits at boot printing invalid env keys         | Zod env validation (fail-fast)                                                                                                       | Compare `.env` names with `.env.example`; never paste values into issues.                                                                                       |
| `failed to establish mongodb connection`, exit 1       | `MONGODB_URI` unreachable (✅ reproduced)                                                                                            | Check the URI host/port, network and that Mongo is running. Do not change `.env` without being asked.                                                           |
| `/api/v1/...` returns 404 `ROUTE_NOT_FOUND`            | No product routes exist yet (✅)                                                                                                     | Expected until M3+; see the master plan.                                                                                                                        |
| Admin shows `API_NOT_CONFIGURED`                       | Production adapters are unimplemented by design                                                                                      | Use `USE_MOCK_DATA` locally; do not invent endpoints.                                                                                                           |
| `EADDRINUSE` / wrong app on 5014, 5015 or the API port | Another process owns the port (this machine also has unrelated listeners on 5011/5012 and an old `dist/server.js` container process) | `ss -ltnp \| grep :PORT` to identify; stop **only** processes you started. Stopping others needs the owner's approval.                                          |
| E2E tests pass/fail against stale code                 | `reuseExistingServer` reuses any server on the port                                                                                  | Stop your own dev server first, or confirm what is listening.                                                                                                   |
| After admin e2e, `git status` shows modified PNGs      | The suite rewrites 7 tracked files in `docs/screenshots/` (✅ M0-T04)                                                                | Review, then `git checkout -- docs/screenshots` **only for those files** (this discards the rewrite; ask first if unsure). Fix to the test output path is OPEN. |
| Server `dist/` seems stale or incomplete               | `dist/.tsbuildinfo` can outlive its outputs (✅ M0-T03: stale Dec-7 file with no JS, build still emitted all 46 files)               | Run `pnpm build` and check `dist/server.js`; deletion of `dist/` is optional and needs your say-so.                                                             |
| Weird module resolution or missing package             | pnpm symlinked `node_modules`                                                                                                        | Run `pnpm install --frozen-lockfile` in that repo. **Do not delete or relink `node_modules`, edit lockfiles or change versions without explicit approval.**     |
| `smoke:health` fails with all probes failed            | Defaults to port 3000 (✅)                                                                                                           | Pass `SMOKE_BASE_URL`.                                                                                                                                          |
| Database behaviour untested                            | No test connects to MongoDB; transactions, indexes and repositories are unverified                                                   | Treat as a known gap (decision N-OPS-02, plan M2-T02).                                                                                                          |

## 12. Shutdown and cleanup

Stop servers you started with Ctrl+C in their terminal. Use `./stop_server.sh` only if you want the whole workspace stack down. Never kill processes you did not start. Build output (`dist/`, `.next/`, `test-results/`) is git-ignored.

## 13. Local security notes

- `.env` stays untracked; `.env.example` holds placeholders only. Do not print, log or commit values (the server logger redacts common secret fields, but not arbitrary strings).
- The dev server binds `HOST=0.0.0.0` in this setup (`.env`), reachable from the LAN and through the Cloudflare tunnel if running; use `127.0.0.1` when you do not want that. The tunnel is managed in the Cloudflare dashboard, not in these repos.
- There is no authentication, session or RBAC yet; nothing local is protected by it. Do not store real customer data.

## 14. Known limitations and consistency notes

- Frontends and backend are not integrated; no end-to-end product flow exists.
- Port defaults disagree across README (5000), smoke script (3000) and this workspace (5013); resolved by `PORT`/`SMOKE_BASE_URL`, not by editing configuration (OPEN, docs/config fix deferred).
- Consistent with `engineering-conventions.md` (§2 pnpm/Node, §3.4 and §4 test rules). No contradictions found beyond the port note above. The conventions doc says CI Node pinning differs by repo (E9); not re-verified here.
- Not executed in this task: installs, `pnpm dev` in any repo (only Playwright-started dev servers and a compiled server boot), `start` for admin/web, `./start_server.sh` start mode, Docker, MongoDB replica-set setup, real SMTP/Cloudinary/Firebase.
