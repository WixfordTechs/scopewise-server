# Logging and redaction guide (M2-T10)

What this codebase logs, what it must never log, and how that is enforced.
Every rule below is backed by code in `src/utils/` and tests in
`tests/unit/` / `tests/db/`. Nothing here depends on a vendor, an external
account or an X-OPS-01 decision.

## 1. Shape and levels

- One structured JSON record per line in production (`pino`); pretty-printed
  in development. Every record carries `name: scopewise-api`, `env` and `pid`.
- Request-scoped lines carry `requestId` (from `RequestContextStore`), and
  `userId` after authentication has succeeded. A `requestId` is not a
  credential.
- Level policy:
  - `error` — unexpected 5xx, job failure (with `err`), lease loss, dead-letter.
  - `warn` — recoverable/operational problems: retry with backoff, lease
    renewal error, recovered stale lease, SMTP not configured, auth failures
    for credential/config reasons.
  - `info` — lifecycle transitions that are not per-request (startup,
    shutdown, scheduler start/stop, jobs scheduled/disabled).
  - `debug` — expected client mistakes (4xx), routine token rejections, and
    per-request access logs. Production level defaults to `info`, so these
    are off unless deliberately raised.

The HTTP access logger (`HttpLoggerMiddleware`) emits only `method`, `url`
(with the query string replaced by `?[REDACTED]`) and `statusCode` — no
headers, no bodies, no cookies. Health probes are skipped.

## 2. Never logged (hard rules)

| Category             | Examples                                                           | Why                      |
| -------------------- | ------------------------------------------------------------------ | ------------------------ |
| Credentials          | passwords, hashes, salts, API keys, client secrets                 | account compromise       |
| One-time codes       | OTP/TOTP, verification codes, recovery codes                       | second-factor bypass     |
| Bearer material      | session tokens, refresh tokens, reset/invite/data-export tokens    | session hijack           |
| Transport secrets    | `Authorization`, `Cookie`, `Set-Cookie`, BFF shared secrets        | impersonation            |
| Provider credentials | SMTP/Cloudinary/Firebase values                                    | third-party compromise   |
| Payloads             | request/response bodies, email bodies, outbox payloads, file bytes | privacy + unbounded size |
| Storage internals    | signed/private storage URLs                                        | private data access      |

Explicit exception, unchanged and documented: **development-only** mail
helpers log the OTP/link when `NODE_ENV !== "production"`
(`UserMailService.logSecrets`, `StaffMailService.logLinks`). Production
never executes those branches, and they are the only intentional
secret-bearing log lines. Do not widen them.

Recipient email addresses do appear in mail-failure logs
(`smtp is not configured; … was not sent`) — that is existing behaviour kept
for support; email **bodies** never do. Treat log sinks as internal
personal data.

## 3. How redaction works

Two layers, so neither a new field name nor a deeper nesting defeats it:

1. **Deep redaction at the logger wrapper** (`src/utils/redaction.ts`,
   applied by every `Logger` method). It walks the bindings, replaces
   sensitive keys with `[REDACTED]`, replaces binary payloads with
   `[REDACTED_BINARY]`, handles arrays/Maps/Sets, redacts `Error` custom
   properties while keeping `name`/`message`/`stack`/`cause`, bounds depth
   (6) and size (50 array items / 100 keys), and detects cycles. It returns
   a **copy** — application data is never mutated by logging.
2. **pino path redaction** (`redactPaths`) as defence in depth for records
   created directly through `logger.raw` (e.g. `pino-http`).

Key matching is case/underscore-insensitive and suffix-based, so
`password`, `new_password`, `passwordHash`, `clientSecret`,
`refreshToken`, `challengeToken`, `verificationCode`, `recoveryCodes`,
`x-staff-bff-key`, `authorization`, `cookie` and friends are covered at any
depth. `code` is deliberately **not** redacted: error codes are a bounded
enum and needed for diagnosis.

Sensitive keys are never turned into metric labels either (see
[`observability-alerts.md`](./observability-alerts.md)).

## 4. Errors

- Expected 4xx: `debug`, no stack.
- Unexpected 5xx: `error` with the `err` object (name/message/stack/cause).
  Stack frames are operational data; error _text_ is not treated as a
  secret, but any credential-shaped property on the error (for example an
  SDK client config) is redacted by layer 1.
- Redaction never suppresses an error: the record is still emitted, only
  its sensitive fields are replaced. "Silence everything" is not an
  accepted alternative to redaction.

## 5. Authentication failures

Single entry point: `recordAuthFailure(audience, reason, context)`
(`src/shared/security/auth-failure.ts`).

- Always increments `auth_failures_total{audience,reason}` exactly once
  with closed enums (`staff`/`user` × `missing_token`, `invalid_token`,
  `forbidden`, `bff_auth`, `invalid_credentials`, `unavailable`).
- Emits one allow-listed record: `audience`, `reason`, `method`, `route`
  (matched pattern), `requestId`, and `suppressed` when relevant. Callers
  cannot pass arbitrary fields; extra keys are dropped.
- `warn` for `invalid_credentials`/`bff_auth`/`unavailable`/`forbidden`,
  `debug` for `missing_token`/`invalid_token`.
- Volume is capped at 20 emitted `warn` records per `(audience, reason)`
  per minute per process (`LogRateLimiter`); the counter is not capped.
- Response semantics are untouched: the same status codes and external
  messages (`Invalid email or password` never reveals whether an account
  exists) are returned with or without observability.

## 6. Scheduler, leases and outbox

- Logs carry the job `name` (a code constant) and counts/durations only.
  Lease owner strings (`host:pid:uuid`) are never logged.
- Aborted runs record a bounded reason (`aborted: lease lost`,
  `aborted: scheduler shutdown`) rather than a raw error message; the raw
  error is logged separately with the error object.
- Outbox logs carry `type` and `eventId`; `lastError` stays on the row
  (truncated to 500 chars). Payloads, recipients and sealed secrets are
  never logged. Mail payload secrets are stored AES-256-GCM-sealed.

## 7. Verification

| Behaviour                                                          | Test                                            |
| ------------------------------------------------------------------ | ----------------------------------------------- |
| Path-level redaction of headers/passwords/tokens                   | `tests/unit/logger-redaction.test.ts`           |
| Deep nested / array / Map / cycle / binary redaction, non-mutation | `tests/unit/redaction.test.ts`                  |
| Error-object and provider-config redaction                         | `tests/unit/redaction.test.ts`                  |
| Wrapper applies deep redaction                                     | `tests/unit/redaction.test.ts`                  |
| Auth failure log fields, levels, rate limiting                     | `tests/unit/auth-failure-observability.test.ts` |
| No credential/token/identity value in auth-failure logs over HTTP  | `tests/db/observability-auth.db.test.ts`        |
| Lease/scheduler log content and bounded abort reasons              | `tests/db/observability-lease.db.test.ts`       |
| No recipient/credential value in outbox metrics                    | `tests/db/outbox-metrics.db.test.ts`            |
