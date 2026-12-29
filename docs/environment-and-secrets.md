# ScopeWise — Environment and Secrets Policy (M0-T09)

> **Task:** M0-T09 · **Status:** policy produced 2026-12-13 · Scope: all three repositories (`scopewise-server`, `scopewise-web`, `scopewise-admin`).
>
> **This document contains variable names, purposes and rules — never values.** No real secret is printed, copied or moved by this policy.
> **Approval status:** the _technology_ choices in this document are existing implementation (Zod-validated environment, `.env` files, BFF shared secrets). The **hosting/secrets-vault decision** (`X-OPS-01`) is `OPEN`; anything that depends on it is marked as such rather than assumed.

---

## 1. Classification model

Every value the system needs falls into exactly one class. The class determines who may see it, where it lives and how it is rotated.

| Class                                 | Meaning                                                                                                                                                                                                                 | May it reach a browser?                                                 | Storage                                                  |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------- |
| **A — Non-secret configuration**      | URLs, ports, flags, limits, folder names                                                                                                                                                                                | yes, if it is genuinely public (`NEXT_PUBLIC_*` only, in a Next.js app) | `.env` per environment                                   |
| **B — Server-only configuration**     | anything the server uses to decide behaviour that would help an attacker (allow-lists, proxy trust, enabled docs/metrics)                                                                                               | **no**                                                                  | `.env` per environment                                   |
| **C — Secret (shared)**               | a bearer-like credential one service sends to another (`STAFF_BFF_SECRET`, `USER_BFF_SECRET`)                                                                                                                           | **no**                                                                  | `.env`, secret manager when `X-OPS-01` lands             |
| **D — Secret (high value)**           | a key that protects stored data or grants external access (DB URI with credentials, SMTP password, Cloudinary secret, Firebase private key, `AUDIT_EMAIL_HASH_KEY`, `STAFF_2FA_ENCRYPTION_KEY`, `TURNSTILE_SECRET_KEY`) | **no**                                                                  | secret manager; `.env` is a development-only convenience |
| **E — Third-party public identifier** | `GOOGLE_CLIENT_ID`, `TURNSTILE_SITE_KEY`                                                                                                                                                                                | yes (public by design)                                                  | `.env`; safe to ship in a page                           |
| **F — Dev-only convenience**          | `SEED_STAFF_PASSWORD`                                                                                                                                                                                                   | **no, never in production**                                             | developer machine only                                   |

Configured public variables are held in server code and passed to the browser deliberately. There is **no** `NEXT_PUBLIC_` variable today that carries a secret, and there must never be.

---

## 2. Verified inventory — `scopewise-server`

Source of truth is the Zod schema (`src/config/env/schema.ts`); the process refuses to boot on an invalid value. "Prod" means required, or defaulted to a production-safe value, when `NODE_ENV=production`.

| Variable                                                                      | Class                       | Dev                                         | Prod                                                 | Default / behaviour if unset                                                  | Purpose                                                                                                                                                        |
| ----------------------------------------------------------------------------- | --------------------------- | ------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                                                    | A                           | required                                    | required                                             | `development`                                                                 | selects production guards                                                                                                                                      |
| `PORT`                                                                        | A                           | optional                                    | optional                                             | `5000` (local stack uses `5013` in `.env`)                                    | listen port                                                                                                                                                    |
| `HOST`                                                                        | A                           | optional                                    | optional                                             | `0.0.0.0`                                                                     | bind address                                                                                                                                                   |
| `LOG_LEVEL`                                                                   | A                           | optional                                    | optional                                             | pino default (`info`)                                                         | log verbosity                                                                                                                                                  |
| `MONGODB_URI`                                                                 | **D**                       | **required**                                | **required**                                         | — (boot fails)                                                                | Atlas connection string (contains credentials)                                                                                                                 |
| `CORS_ORIGINS`                                                                | B                           | optional                                    | optional                                             | empty = no cross-origin access                                                | explicit allow-list; both BFFs are same-origin server-to-server, so it stays empty for them                                                                    |
| `REQUEST_TIMEOUT_MS`                                                          | A                           | optional                                    | optional                                             | `15000`                                                                       | per-request timeout                                                                                                                                            |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX`                                     | A                           | optional                                    | optional                                             | `60000` / `120`                                                               | global per-IP limiter                                                                                                                                          |
| `RATE_LIMIT_STORE`                                                            | B                           | optional                                    | optional                                             | `memory`                                                                      | `mongo` required when more than one instance runs                                                                                                              |
| `BODY_LIMIT`                                                                  | A                           | optional                                    | optional                                             | `1mb`                                                                         | JSON body cap                                                                                                                                                  |
| `UPLOAD_CONCURRENCY`                                                          | A                           | optional                                    | optional                                             | `4` (1-16)                                                                    | maximum simultaneous upload requests (body parse + scan + storage); excess uploads get 503 + Retry-After before buffering                                      |
| `INDEX_CHECK_ON_START`                                                        | B                           | optional                                    | optional                                             | on in production                                                              | refuse to boot while a declared index is missing                                                                                                               |
| `TRUST_PROXY`                                                                 | **B**                       | optional                                    | **must be set deliberately**                         | `0` (no proxy)                                                                | hop count or proxy allow-list; a wrong value breaks IP limits and audit. Depends on `X-OPS-01`                                                                 |
| `METRICS_ENABLED`                                                             | B                           | optional                                    | optional                                             | on outside production, off inside                                             | exposes `/metrics` and `/docs`                                                                                                                                 |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USERNAME` / `SMTP_PASSWORD` | **D**                       | optional group                              | optional group                                       | all-or-nothing; unset = email disabled; 465 requires `SMTP_SECURE=true`       | transactional mail                                                                                                                                             |
| `EMAIL_FROM`                                                                  | A                           | optional                                    | optional                                             | falls back to `SMTP_USERNAME`                                                 | `From` header                                                                                                                                                  |
| `CLOUDINARY_CLOUD_NAME` / `CLOUDINARY_API_KEY` / `CLOUDINARY_API_SECRET`      | **D**                       | optional group                              | optional group                                       | all-or-nothing; unset = uploads 503                                           | media storage                                                                                                                                                  |
| `CLOUDINARY_FOLDER`                                                           | A                           | optional                                    | optional                                             | `scopewise`                                                                   | ownership boundary for deletes                                                                                                                                 |
| `MEDIA_CLEANUP_INTERVAL_MS`                                                   | A                           | optional                                    | optional                                             | `15m`                                                                         | tombstone sweep interval; `0` disables                                                                                                                         |
| `FILE_SWEEP_INTERVAL_MS`                                                      | A                           | optional                                    | optional                                             | `6h`                                                                          | orphan-file sweep (seven-day rule, N-FILE-01); `0` disables                                                                                                    |
| `FILE_URL_TTL_SECONDS`                                                        | A                           | optional                                    | optional                                             | `300`                                                                         | lifetime of a signed download link for a project file (30–3600 s, X-FILE-02)                                                                                   |
| `CLAMD_SOCKET` / `CLAMD_HOST` / `CLAMD_PORT` / `CLAMD_TIMEOUT_MS`             | B                           | optional (EICAR fallback when unset)        | **should be set** (unset = uploads 503, fail closed) | socket or host+port (never both); port `3310`, timeout `10s`                  | self-hosted ClamAV malware scanning before storage (X-FILE-01, decided 2026-12-19)                                                                             |
| `CHROMIUM_EXECUTABLE_PATH`                                                    | A                           | optional                                    | should be set                                        | unset = PDF rendering 503                                                     | D9: the Chromium the deployment installs (`puppeteer-core` ships none); bundled Noto Sans Bengali 3.011 — see `docs/pdf-rendering.md`                          |
| `PDF_RENDER_CONCURRENCY`                                                      | A                           | optional                                    | optional                                             | `2` (1-8)                                                                     | maximum concurrent Chromium renders; each render launches its own browser and costs a few hundred MB of RSS, so the queue is bounded and answers 503 when full |
| `FIREBASE_PROJECT_ID` / `FIREBASE_CLIENT_EMAIL` / `FIREBASE_PRIVATE_KEY`      | **D**                       | optional group                              | optional group                                       | all-or-nothing; unset = push skipped                                          | FCM push                                                                                                                                                       |
| `STAFF_ALLOWED_EMAIL_DOMAINS`                                                 | B                           | optional (any domain)                       | **required**                                         | — (boot fails in production)                                                  | staff invitation domain allow-list (SA-12)                                                                                                                     |
| `ADMIN_APP_URL`                                                               | A/E                         | optional                                    | should be set                                        | `http://localhost:5015`                                                       | invite/reset links + Origin check                                                                                                                              |
| `WEB_APP_URL`                                                                 | A/E                         | optional                                    | should be set                                        | `http://localhost:5014`                                                       | customer reset links                                                                                                                                           |
| `STAFF_BFF_SECRET`                                                            | **C**                       | **required for staff routes to work**       | **required** (≥32 chars)                             | unset = staff routes return 503                                               | shared secret between admin BFF and API (SA-18)                                                                                                                |
| `USER_BFF_SECRET`                                                             | **C**                       | **required for customer routes to work**    | **required** (≥32 chars)                             | unset = customer routes return 503                                            | shared secret between web BFF and API                                                                                                                          |
| `STAFF_2FA_ENCRYPTION_KEY`                                                    | **D**                       | optional (fixed dev fallback)               | **required** (≥32 chars)                             | — (boot fails in production)                                                  | AES-256-GCM key sealing TOTP secrets (SA-27)                                                                                                                   |
| `AUDIT_EMAIL_HASH_KEY`                                                        | **D**                       | optional (dev fallback)                     | **required** (≥32 chars)                             | — (boot fails in production)                                                  | HMAC key for customer audit email hashes (DS-05)                                                                                                               |
| `STAFF_2FA_REQUIRED`                                                          | B                           | optional                                    | **cannot be false**                                  | on in production, off elsewhere                                               | forced 2FA enrolment (SA-25)                                                                                                                                   |
| `GOOGLE_CLIENT_ID`                                                            | E                           | optional                                    | optional                                             | unset = Google sign-in 503                                                    | OIDC audience for Google sign-in                                                                                                                               |
| `TURNSTILE_SECRET_KEY`                                                        | **D**                       | optional (checks skipped unless enforced)   | **required**                                         | — (boot fails in production)                                                  | Cloudflare Turnstile verification (UA-09)                                                                                                                      |
| `CAPTCHA_ENFORCE`                                                             | B                           | optional (`true` to test Turnstile locally) | **cannot be false**                                  | on in production, off elsewhere                                               | explicit Turnstile enforcement override; requires `TURNSTILE_SECRET_KEY` when true                                                                             |
| `TURNSTILE_EXPECTED_HOSTNAMES`                                                | B                           | optional                                    | should be set                                        | empty = response hostname not checked                                         | comma-separated hostnames accepted in Turnstile siteverify responses                                                                                           |
| `SEED_STAFF_PASSWORD`                                                         | **F**                       | optional                                    | **must not be set**                                  | unset = seed command refuses                                                  | developer staff seed only                                                                                                                                      |
| `PAYMENT_ENABLED_PROVIDERS`                                                   | B                           | optional                                    | optional                                             | empty = every configured provider is enabled                                  | comma-separated provider id allow-list for new payments (unknown ids fail boot)                                                                                |
| `PAYMENT_DEFAULT_PROVIDER`                                                    | B                           | optional                                    | optional                                             | unset = deterministic single enabled provider; multiple need explicit default | default provider for new payments; must be enabled/configured and listed when allow-list is set                                                                |
| `SP_ENDPOINT` / `SP_USERNAME` / `SP_PASSWORD` / `SP_PREFIX` / `SP_RETURN_URL` | **D** (sandbox credentials) | optional group, local only                  | **must not be set**                                  | all-or-nothing; unset = sandbox payment unavailable (503)                     | ShurjoPay sandbox namespace (local testing only; exact sandbox host; local return URL)                                                                         |

**Production guards implemented in `superRefine`** (boot fails if violated): missing `STAFF_ALLOWED_EMAIL_DOMAINS`, `STAFF_BFF_SECRET`, `STAFF_2FA_ENCRYPTION_KEY`, `AUDIT_EMAIL_HASH_KEY`, `USER_BFF_SECRET`, `TURNSTILE_SECRET_KEY`; `STAFF_2FA_REQUIRED=false`; partially-set SMTP, Cloudinary or Firebase groups; `SMTP_PORT=465` with `SMTP_SECURE=false` (implicit TLS must be enabled for that port — otherwise every send would start a plaintext session); `CLAMD_SOCKET` and `CLAMD_HOST` both set (choose one, never both).

---

## 3. Verified inventory — `scopewise-web` (BFF) and `scopewise-admin`

Both apps are Next.js BFFs: the browser never calls the API. All API values below are read **server-side only** (Route Handlers / Server Actions).

| App   | Variable              | Class | Browser? | Behaviour if unset                                                                           |
| ----- | --------------------- | ----- | -------- | -------------------------------------------------------------------------------------------- |
| web   | `API_BASE_URL`        | A     | no       | auth disabled → the app stays the offline prototype (deliberate)                             |
| web   | `USER_BFF_SECRET`     | **C** | **no**   | must equal the server's value; without both, auth is off                                     |
| web   | `WEB_APP_URL`         | A/E   | no       | used for the Origin check and cookie naming; must be the exact public origin behind a tunnel |
| web   | `GOOGLE_CLIENT_ID`    | E     | yes      | Google button hidden                                                                         |
| web   | `TURNSTILE_SITE_KEY`  | E     | yes      | widget not rendered                                                                          |
| admin | `API_BASE_URL`        | A     | no       | console falls back to mock mode for the ports that are still mocked                          |
| admin | `STAFF_BFF_SECRET`    | **C** | **no**   | staff API returns 401; sign-in impossible                                                    |
| admin | `ADMIN_APP_URL`       | A/E   | no       | Origin check target for state-changing requests                                              |
| admin | `NEXT_PUBLIC_APP_ENV` | A     | yes      | label only                                                                                   |
| admin | `USE_MOCK_DATA`       | B     | no       | mock mode for unit/e2e tests; **refused in a production build**                              |

`STAFF_BFF_SECRET` and `USER_BFF_SECRET` are the **same secret on two machines** (API + the matching BFF). They are two variables because the two BFFs are separate principals.

---

## 4. Secret handling rules

1. **Never commit a secret.** Verified: all three repositories track only `.env.example`; `.env`, `.env.*` (and `!.env.example`) are ignored in each `.gitignore`, and `git ls-files` shows no real env file. The web app additionally uses `.env.local`, which is ignored.
2. **`.env.example` documents names, never values.** Placeholders are literal dummy text (e.g. a description), no live key is ever pasted into it.
3. **One secret, one purpose.** `STAFF_2FA_ENCRYPTION_KEY` only seals TOTP secrets; `AUDIT_EMAIL_HASH_KEY` only hashes audit emails; neither may be reused for tokens, cookies or session ids.
4. **No secret in a URL, a log line, an error message or an audit record.** Tokens are emailed as links but never logged in production; audit metadata is allow-listed per event (`audit_event_metadata`) and rejects unknown keys.
5. **No secret in the browser.** Only class A/B `NEXT_PUBLIC_*` values or class E public identifiers may reach client code. The web app's `lib/customer-auth/client.ts` sends no secret to the browser.
6. **Secrets are read once at boot** through the Zod schema, so a missing/invalid secret fails at start-up rather than at the first request (the `requireBff` guard is the one deliberate exception: it fails closed with 503 instead of crashing).
7. **Never print them in a shell.** Inspecting configuration means listing names (`cut -d= -f1 .env`), never values. This policy document was produced that way.

---

## 5. Environment separation

| Aspect               | Development                                                                           | Test (`NODE_ENV=test`)                                                                               | Production                                                    |
| -------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Database             | developer Atlas cluster (`MONGODB_URI` in `.env`)                                     | `pnpm test:db` starts a throwaway single-node replica set on a random loopback port; refuses `27017` | Atlas; replica set required for transactions                  |
| Secrets              | `.env` on the developer machine; dev fallbacks exist for the two encryption/hash keys | in-process fakes; no real network                                                                    | real secrets, all required groups enforced                    |
| Email                | real SMTP if configured, otherwise the invite/reset link is logged                    | not sent                                                                                             | real SMTP; delivery failure reported, never fatal             |
| Push / media         | skipped when the group is unset                                                       | skipped                                                                                              | configured                                                    |
| 2FA                  | off by default (`STAFF_2FA_REQUIRED`)                                                 | off                                                                                                  | **forced**, cannot be disabled                                |
| Turnstile            | skipped unless `CAPTCHA_ENFORCE=true`                                                 | skipped unless `CAPTCHA_ENFORCE=true`                                                                | required, cannot be disabled                                  |
| `/docs` + `/metrics` | on                                                                                    | on                                                                                                   | **off** unless explicitly enabled                             |
| Indexes              | `autoIndex` on in dev                                                                 | created by the test harness                                                                          | **off**; `indexes:sync` is a deploy step; boot fails on a gap |
| Mock data (admin)    | allowed                                                                               | allowed                                                                                              | refused                                                       |

**Staging is not defined.** There is no staging environment, pipeline or IaC in any repository (`INF-14`), and `X-OPS-01` is `OPEN`. Until that decision exists, "staging" must not be invented in a runbook.

---

## 6. Rotation

Rotation is possible today only by editing the environment on the host and restarting — there is no vault, no versioned secret reference, and no dual-secret acceptance window. That is the gap `X-OPS-01` must close before launch.

| Secret                                        | Rotation effect                                               | Safe procedure                                                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MONGODB_URI` (DB password)                   | none on data; in-flight connections drop                      | rotate the DB user password in Atlas, update both API and deploy environment, restart, verify `/health/ready` and `indexes:check`                                       |
| `STAFF_BFF_SECRET`                            | admin sign-in breaks until **both** sides match               | set on the API and the admin app in the same deploy window; every staff session survives (tokens are not derived from it), but requests fail with 401 while they differ |
| `USER_BFF_SECRET`                             | customer requests fail until both sides match                 | same procedure                                                                                                                                                          |
| `STAFF_2FA_ENCRYPTION_KEY`                    | **existing sealed TOTP secrets become unreadable**            | planned maintenance: rotate, then reset 2FA for every staff member (`pnpm reset:staff-2fa` / admin reset), each reset audited; staff must re-enrol                      |
| `AUDIT_EMAIL_HASH_KEY`                        | old hashes no longer match new ones; **cannot be re-derived** | rotate only with a documented cut-over date; keep the old key available for the retention window if lookups must span it, otherwise accept the discontinuity            |
| `SMTP_PASSWORD`                               | mail fails until updated                                      | rotate at the provider, update, restart, send a test invitation                                                                                                         |
| `CLOUDINARY_API_SECRET`                       | uploads/deletes fail (503 / errors)                           | rotate in Cloudinary console, update, restart, verify an upload and a tombstone sweep                                                                                   |
| `FIREBASE_PRIVATE_KEY`                        | push fails                                                    | rotate the service-account key, update the escaped value, restart                                                                                                       |
| `TURNSTILE_SECRET_KEY` + `TURNSTILE_SITE_KEY` | sign-up fails closed                                          | rotate the pair together (server secret + web site key)                                                                                                                 |
| `GOOGLE_CLIENT_ID`                            | Google sign-in fails                                          | update both API and web; add/remove authorised origins in the OAuth client                                                                                              |
| `SEED_STAFF_PASSWORD`                         | none in production (must be absent)                           | developer machine only; regenerate per developer                                                                                                                        |

**Owners:** none are recorded yet — there is no named owner for any secret until operations is defined (`X-OPS-01`). Until then, treat the owner as "the person who last deployed", and record every rotation in the deploy log.

---

## 7. CI/CD exposure prevention

- The server CI workflow (`.github/workflows/ci.yml`) uses **no secrets and no env block**: it runs install → typecheck → lint → format → tests → build with `permissions: contents: read`. Verified by inspection (no `secrets.` or `env:` keys).
- `install --frozen-lockfile` everywhere, so a compromised transitive version cannot be introduced by a CI install.
- `pnpm audit --prod` is part of the dependency policy routine, not of CI (documented gap, `dependency-policy.md`).
- No CI job connects to the real database. The database test job starts a throwaway replica set, so a CI compromise cannot read production data.
- **Rules for the future pipeline:** secrets are injected as environment variables from the platform's secret store at deploy time (never baked into an image), production secrets are never available to pull-request workflows from forks, and no build log may echo an env value (no `set -x` around secret export).

---

## 8. Logging and error-reporting restrictions

Implemented today:

- **pino redaction** covers `req.headers.authorization`, `req.headers.cookie`, `req.headers['x-api-key']`, `res.headers['set-cookie']` and the paths `*.password`, `*.newPassword`, `*.currentPassword`, `*.refreshToken`, `*.accessToken`, `*.token`, `*.secret`, `*.apiKey` (see `src/utils/logger.ts`). Redaction is by **path**, so a new nested field name must be added when it appears.
- **Audit** stores only allow-listed metadata per event; passwords, tokens and cookies are never written; a failed staff sign-in stores the typed email (SA-22) while customer events store only a keyed hash (DS-05).
- **Errors** are normalised into the standard envelope with a `requestId`; internal messages and stack traces are not returned to clients in production.

Rules to keep:

1. Never log a request body for auth, token, invitation, reset or payment routes.
2. Never log a full `MONGODB_URI`, SMTP or Cloudinary credential — log the host/database name at most.
3. Error tracking (Sentry or equivalent) does not exist yet (`INF-09`); when it is added, it must receive the same redaction and must not capture cookies, tokens or raw request bodies.
4. `/metrics` and `/docs` stay off in production unless placed behind a private network (`METRICS_ENABLED`).

---

## 9. Local developer setup

1. Copy the template: `cp scopewise-server/.env.example scopewise-server/.env`; do the same for `scopewise-web/.env.example` → `.env.local` (the web template ships with every line commented out, so uncomment the ones you need) and `scopewise-admin/.env.example` → `.env`.
2. Minimum server values: `NODE_ENV`, `PORT=5013`, `MONGODB_URI` (Atlas), and the two BFF secrets so auth routes work:
   - `STAFF_BFF_SECRET` and `USER_BFF_SECRET` — generate with `openssl rand -base64 32` and paste the **same** value into the matching frontend `.env`.
   - `STAFF_2FA_ENCRYPTION_KEY`, `AUDIT_EMAIL_HASH_KEY` — generate the same way; development has internal fallbacks, production does not.
3. Frontend values: `API_BASE_URL` (e.g. `http://localhost:5013/api/v1`), `ADMIN_APP_URL` / `WEB_APP_URL` (must match the origin actually served), `GOOGLE_CLIENT_ID` / `TURNSTILE_SITE_KEY` when testing those buttons.
4. Staff seed (once): `SEED_STAFF_PASSWORD=… pnpm seed:staff` in `scopewise-server`. It refuses to run in production, without the variable, or when any staff already exists.
5. Start the stack with `./start_server.sh` from the workspace root (API `5013`, web `5014`, admin `5015`); check with `./start_server.sh --check`.
6. Indexes in development are created by `autoIndex`; run `pnpm indexes:sync` if you prefer explicit creation. Database tests: `pnpm test:db`.

Local `.env` files are ignored by git; never place a real production credential in a development file, and never share the developer Atlas URI in a document or chat.

---

## 10. Gaps and risks (recorded, not fixed here)

| #   | Gap                                                                                                                                                                                                                                                                                                                | Evidence                                               | Risk                                                                                         | Remedy                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1   | `scopewise-server/.env.example` is **missing 10 variables** that the schema defines: `STAFF_BFF_SECRET`, `USER_BFF_SECRET`, `STAFF_2FA_ENCRYPTION_KEY`, `STAFF_2FA_REQUIRED`, `AUDIT_EMAIL_HASH_KEY`, `TURNSTILE_SECRET_KEY`, `GOOGLE_CLIENT_ID`, `INDEX_CHECK_ON_START`, `METRICS_ENABLED`, `SEED_STAFF_PASSWORD` | `comm` of schema names vs template names               | a new developer cannot bring up auth; production secrets get "discovered" at deploy time     | update the template (documentation change; not done in this task)                   |
| 2   | The same template still advertises `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`, which are **not** in the env schema and are used by no code                                                                                                                                                                            | schema has no `AI_*`; provider decision `X-AI-01` OPEN | someone may believe AI is configured                                                         | remove or mark "not implemented until M9"                                           |
| 3   | `scopewise-admin/.env.example` omits `STAFF_BFF_SECRET` (the app reads it)                                                                                                                                                                                                                                         | `grep process.env` in admin vs template names          | sign-in fails with 401 for anyone following the template                                     | add it (`openssl rand -base64 32`)                                                  |
| 4   | `scopewise-web/.env.example` documents every variable **commented out**                                                                                                                                                                                                                                            | template inspection                                    | copying it produces a prototype-only app, silently                                           | state the minimum two lines to uncomment (already described in the file's comments) |
| 5   | No secret manager / vault; secrets live in host env files                                                                                                                                                                                                                                                          | no vault config anywhere                               | rotation is manual and error-prone; no audit of who read a secret                            | `X-OPS-01`                                                                          |
| 6   | No dual-accept window for the two BFF secrets                                                                                                                                                                                                                                                                      | `requireBff` compares one value                        | rotating either secret breaks that audience until both sides deploy                          | add a two-key window or accept a planned outage                                     |
| 7   | Rotating `STAFF_2FA_ENCRYPTION_KEY` invalidates every enrolled staff member                                                                                                                                                                                                                                        | sealed secrets cannot be re-decrypted                  | staff lockout                                                                                | documented procedure in §6; needs an admin reset for every account                  |
| 8   | `AUDIT_EMAIL_HASH_KEY` rotation creates a permanent discontinuity                                                                                                                                                                                                                                                  | keyed HMAC cannot be recomputed                        | old hashes stop matching                                                                     | record the cut-over date; keep the old key for the retention window                 |
| 9   | `TRUST_PROXY` has no correct production value yet                                                                                                                                                                                                                                                                  | `X-OPS-01` OPEN                                        | wrong trust ⇒ every client shares one IP (rate limits/audit wrong) or clients spoof their IP | decide hosting first; `docs/hosting-and-proxies.md` explains the options            |
| 10  | Development staff/customer routes 503 until the BFF secrets are set                                                                                                                                                                                                                                                | `requireBff` fails closed                              | looks like a bug on a fresh checkout                                                         | template fix (#1) + the local setup steps above                                     |
| 11  | No staging environment exists                                                                                                                                                                                                                                                                                      | no pipeline/IaC in any repo                            | a secret rotation cannot be rehearsed                                                        | `INF-14` / `X-OPS-01`                                                               |
| 12  | Error tracking absent                                                                                                                                                                                                                                                                                              | `INF-09` not started                                   | redaction rules cannot be verified against a real tracker yet                                | specify redaction before enabling any tracker                                       |
| 13  | `SEED_STAFF_PASSWORD` is a plain env var on developer machines                                                                                                                                                                                                                                                     | implemented and guarded (refuses in production)        | weak developer passwords                                                                     | keep it dev-only; generate per developer                                            |

---

## 11. Verification

| Check                              | Command                                              | Result                                              |
| ---------------------------------- | ---------------------------------------------------- | --------------------------------------------------- |
| Only templates are tracked         | `git ls-files \| grep -E "\.env"` in all three repos | `.env.example` only                                 |
| Env files are ignored              | `grep -nE "^\.env" .gitignore` in each repo          | `.env` and `.env.*` ignored, `!.env.example` kept   |
| Server schema is the contract      | `src/config/env/schema.ts` read in full              | 39 variables + 7 production guards + 3 group guards |
| Template drift                     | `comm -23` of schema names vs `.env.example` names   | 10 missing, 3 stale `AI_*` (gap #1, #2)             |
| Frontend variables                 | `grep -rhoE "process\.env\.[A-Z0-9_]+"` per app      | admin: 7 names, web: 5 names, all classified above  |
| CI uses no secrets                 | `.github/workflows/ci.yml` inspection                | no `secrets.`, no `env:` block                      |
| Log redaction                      | `src/utils/logger.ts`                                | 4 header paths + 8 key patterns                     |
| No secret printed during this task | this document, and the shell history of the task     | variable **names** only                             |

No runtime environment variable, deployment configuration or secret was changed by this task.

## PR2 update — staging/deployment reference (2026-12-19)

- The canonical deployment/environment reference for all three services is now
  [`staging-deployment.md`](./staging-deployment.md) (Railway configs, required/optional/secret variables,
  production guards, database initialization, ClamAV staging, health probes, rollback).
- `.env.example` now documents the previously missing `FILE_SWEEP_INTERVAL_MS` and
  `CHROMIUM_EXECUTABLE_PATH`; the `AI_*` group is part of the validated schema.
- Server deploy preflight: `pnpm env:check` validates the full schema and prints only safe flags.
  `pnpm db:verify` runs `indexes:check` + `audit:verify-role` with the app user.
- Production now also rejects non-HTTPS `WEB_APP_URL`/`ADMIN_APP_URL` and non-HTTPS `CORS_ORIGINS`
  (PR1), and `scopewise-web`/`scopewise-admin` reject non-HTTPS `API_BASE_URL` in production.
- Backup/restore procedure (documented, not yet drilled): [`backup-and-recovery.md`](./backup-and-recovery.md).

## Payment provider configuration update (2026-12-20)

The payment boundary is now provider-neutral and configuration-driven. Full architecture and onboarding rules are
in `payment-architecture.md`, `payment-provider-onboarding.md` and `payment-coupling-list.md`.

- **Selection variables** (provider-neutral): `PAYMENT_ENABLED_PROVIDERS` (comma-separated allow-list; empty means
  every configured provider is enabled) and `PAYMENT_DEFAULT_PROVIDER` (required to select a default when more than
  one provider is enabled; must be listed when the allow-list is non-empty and must have a complete configuration).
  Both are optional and safe to report in `pnpm env:check` (lists/ids only, never values).
- **Provider-specific namespace** (current sandbox adapter): `SP_ENDPOINT`, `SP_USERNAME`, `SP_PASSWORD`,
  `SP_PREFIX`, `SP_RETURN_URL` are an all-or-nothing ShurjoPay **sandbox-only** group. The group is rejected in
  `NODE_ENV=production`; `SP_ENDPOINT` must equal `https://sandbox.shurjopayment.com`; `SP_RETURN_URL` must be
  `localhost`/`127.0.0.1` (the generic local return route is `/payments/return/shurjopay`; the old
  `/payments/shurjopay/return` remains an alias). Enabling/defaulting `shurjopay` without the complete group fails
  boot. No live ShurjoPay credential or endpoint is supported.
- **Production guards added to `superRefine`**: partial `SP_*` group; any `SP_*` value in production;
  non-sandbox `SP_ENDPOINT`; non-local `SP_RETURN_URL`; `shurjopay` enabled/defaulted without the group;
  `PAYMENT_DEFAULT_PROVIDER` not in `PAYMENT_ENABLED_PROVIDERS`; unknown provider ids.
- **Status distinction:** provider abstraction, selection, intent model and local sandbox verification are
  **IMPLEMENTED**; browser-return boundary is implemented while webhooks are **PARTIAL / NOT IMPLEMENTED** (no
  invented callback; ShurjoPay declares `webhooks: false`); live provider/funds movement, live billing and real
  money ledger/fund integration remain **BLOCKED** on `X-FIN-01` / `M14-T01` / `R6-01` (and related legal/finance
  decisions). `PRODUCT_DECISIONS.md` is unchanged by this implementation.
- The historical gaps in §10 above are retained as the original audit record; later PR1/PR2/payment updates fixed
  several of them (see the PR2 update and this section). Payment `SP_*` variables are local-only and must never be
  copied into web/admin env or any committed file.
