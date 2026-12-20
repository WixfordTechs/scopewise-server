# scopewise-server

Production-ready **Node.js + Express 5 + TypeScript + MongoDB** backend for Scopewise.

Built so you never start from zero again: typed configuration, a single response
envelope, a class-based error system, structured logging with request correlation,
strict middleware ordering, graceful shutdown, tests and CI — all wired
and verified.

---

## Features

| Area              | What you get                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------ |
| **Runtime**       | Node 22/24, ESM, Express 5 (async errors forwarded natively)                               |
| **Language**      | TypeScript 6, `strict` + `noUncheckedIndexedAccess` + `verbatimModuleSyntax`               |
| **Config**        | Zod-validated env loaded once; invalid vars fail fast with a precise report                |
| **Errors**        | `AppError` hierarchy → one normalizer → one JSON envelope, stable `code` per error         |
| **Validation**    | Zod schemas coerce `process.env`; same schemas reusable for request bodies                 |
| **Observability** | pino JSON logs, per-request `X-Request-Id` via `AsyncLocalStorage`, secret redaction       |
| **Security**      | helmet, CORS allow-list, global rate limiting, bounded body size, no `x-powered-by`        |
| **Resilience**    | per-request timeout, graceful drain on SIGTERM, forced exit watchdog                       |
| **Operability**   | `/health/live` vs `/health/ready`, `/metrics`                                              |
| **Email**         | Optional pooled SMTP transport (Gmail App Password), connection verified at boot           |
| **Media**         | Optional Cloudinary uploads with a delete contract that cannot leak orphaned files         |
| **Push**          | Optional Firebase Cloud Messaging: device tokens, 500-token batches, dead-token retirement |
| **Docs**          | OpenAPI 3.1 generated from the Zod schemas, Swagger UI at `/docs`                          |
| **Quality**       | ESLint 10 flat config, Prettier, vitest + supertest, husky + lint-staged, GitHub Actions   |

---

## Quick start

```bash
# 1. Install
pnpm install

# 2. Configure
cp .env.example .env
#    then set MONGODB_URI

# 3. Run
pnpm dev
```

Verify:

```bash
curl http://localhost:5000/health/live
# {"success":true,"statusCode":200,"message":"Success","data":{"status":"ok",...}}
```

### MongoDB

Local install works, but **production requires a replica set or sharded cluster**
because the application uses transactions and refuses to boot against a
standalone in `NODE_ENV=production`.

Start MongoDB on the host (or point `MONGODB_URI` at a hosted cluster). A
single-node local replica set is enough for development:

```bash
mongod --replSet rs0 --dbpath /path/to/data
mongosh --eval 'rs.initiate()'
```

### Email (SMTP)

Email is optional. With `SMTP_HOST`, `SMTP_USERNAME` and `SMTP_PASSWORD` set,
the server verifies the connection at boot and reuses a pooled transport from
`src/utils/mailer.ts`. With all three unset it boots normally and
`mailer.send()` fails with `503 SERVICE_UNAVAILABLE`.

Gmail needs an **App Password** (Google account → 2-step verification →
App passwords), never the account password:

```bash
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USERNAME=you@gmail.com
SMTP_PASSWORD=your-app-password
EMAIL_FROM="Scopewise <you@gmail.com>"
```

```ts
import { mailer } from "@utils/mailer.js";

await mailer.send({ to, subject: "Welcome", text: "..." });
```

### Media (Cloudinary)

Uploads are optional. Set the three credentials to enable them; otherwise the
API boots normally and uploads return `503 SERVICE_UNAVAILABLE`.

```bash
CLOUDINARY_CLOUD_NAME=your-cloud-name
CLOUDINARY_API_KEY=your-api-key
CLOUDINARY_API_SECRET=your-api-secret
CLOUDINARY_FOLDER=scopewise
```

`src/shared/media/cloudinary.storage.ts` streams a buffer to
`CLOUDINARY_FOLDER/<scope>` and returns the `publicId` plus the delivery URL.
`src/modules/media/` records every upload in MongoDB and owns the delete
contract:

- **Nothing is deleted without a row.** `MediaService.remove()` writes a
  `deleting` tombstone, destroys the asset in Cloudinary, and only then removes
  the row. If Cloudinary fails, the tombstone stays and the sweep retries it
  every `MEDIA_CLEANUP_INTERVAL_MS` — a failed delete cannot silently become
  leaked storage.
- **Upload compensation.** If the row cannot be written after a successful
  upload, the asset is destroyed immediately.
- **Ownership fence.** Deletes are refused for any public id outside
  `CLOUDINARY_FOLDER`, so this deployment can never erase another project's
  files.
- **Replacing media.** After saving a document, call
  `MediaService.discardRemoved(before, after)` with the old and new records; any
  owned upload that disappeared is destroyed through the same path.

```ts
import { MediaService } from "@modules/media/services/media.service.js";

const asset = await MediaService.upload({
  bytes: file.buffer,
  scope: "avatars",
  filename: file.originalname,
});

await MediaService.remove(asset.publicId);
```

### Push notifications (Firebase)

FCM is optional. With a complete service account the server verifies the
credentials at boot and can push to every active device of an account; without
one, pushes are skipped and the API still boots.

```bash
FIREBASE_PROJECT_ID=your-project-id
FIREBASE_CLIENT_EMAIL=firebase-adminsdk-xxxxx@your-project-id.iam.gserviceaccount.com
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
```

Generate the key in **Firebase → Project settings → Service accounts →
Generate new private key**. `src/config/firebase.ts` expands the literal `\n`
escapes once, so the key can live in `.env` like any other value.

`src/modules/notifications/` keeps one row per installation (the token is
unique, so signing in on a shared device moves the row to the new owner) and
sends in batches of 500:

```ts
import { PushService } from "@modules/notifications/services/push.service.js";

await PushService.sendToUser(userId, {
  title: "New invoice",
  body: "Invoice #42 is ready",
  data: { screen: "invoices" },
});
```

A token FCM rejects permanently (`registration-token-not-registered`, …) is
deactivated and never retried. Transient failures stay active and are counted
in `PushResult.failed`, so one unavailable batch never fails the request that
triggered the notification. `DeviceService.register`, `list`, `remove` and
`removeAll` back the future `/api/v1/devices` routes; none are mounted yet
because authentication is still a placeholder.

---

## Scripts

| Command                                      | Purpose                                                      |
| -------------------------------------------- | ------------------------------------------------------------ |
| `pnpm dev`                                   | Watch mode via `tsx`                                         |
| `pnpm build`                                 | Compile to `dist/` and rewrite `@` aliases to relative paths |
| `pnpm start`                                 | Run the compiled build                                       |
| `pnpm typecheck`                             | `tsc --noEmit`                                               |
| `pnpm lint` / `lint:fix`                     | ESLint (flat config)                                         |
| `pnpm format` / `format:check`               | Prettier                                                     |
| `pnpm test` / `test:watch` / `test:coverage` | vitest                                                       |
| `pnpm openapi:generate`                      | Write `docs/openapi.json` from the Zod schemas               |
| `pnpm verify`                                | typecheck + lint + format:check + tests (what CI runs)       |
| `pnpm smoke:health`                          | Probe a running instance's health endpoints                  |

---

## API documentation

The OpenAPI 3.1 spec is **generated from the same Zod schemas used at runtime**,
so it cannot drift from the implementation.

- **Swagger UI** → `http://localhost:5000/docs`
- **Raw spec** → `http://localhost:5000/docs/openapi.json`
- **Committed artifact** → `docs/openapi.json` (regenerate with `pnpm openapi:generate`)

CI runs `pnpm openapi:generate` and fails if `docs/openapi.json` changed, so the
committed spec is always current. Generate client SDKs from it rather than
hand-writing them.

Both `/docs` and `/metrics` are controlled by `METRICS_ENABLED` — on by default
outside production, off in production unless you opt in. They reveal your route
surface and traffic volume, so put them behind a private network if enabled.

**Documenting a new endpoint:** build the response schema with Zod and register
it with `doc.registry.registerPath(...)` next to the route.

### Proposed admin contracts (not implemented)

Phase 3 design documents for the Admin Review Queue. None of these routes or models exist:

- [Review Queue API contract proposal](./docs/backend-contract-review-queue.md)
- [Proposed Review Queue OpenAPI](./docs/openapi.review-queue.proposal.yaml)
- [Authentication and RBAC proposal](./docs/authentication-and-rbac-proposal.md)
- [Review Queue business decisions](./docs/review-queue-business-decisions.md)

The proposed OpenAPI file is intentionally separate from the generated live `docs/openapi.json` and
is not served by `/docs`.

---

## Metrics

`/metrics` exposes Prometheus text format:

| Metric                                | Type      | Labels                     | Purpose                                    |
| ------------------------------------- | --------- | -------------------------- | ------------------------------------------ |
| `http_requests_total`                 | counter   | method, route, status_code | Traffic + error rate                       |
| `http_request_duration_seconds`       | histogram | method, route, status_code | Latency (p50/p95/p99)                      |
| `http_requests_in_flight`             | gauge     | method                     | Concurrency / saturation                   |
| `process_uptime_seconds`              | gauge     | service                    | Uptime                                     |
| `process_memory_usage_bytes`          | gauge     | kind (heap/external/rss…)  | Heap, external, array buffers, RSS         |
| `upload_active_operations`            | gauge     | —                          | Active upload requests holding a slot      |
| `upload_concurrency_rejections_total` | counter   | —                          | Uploads rejected at the concurrency bound  |
| `pdf_active_renders`                  | gauge     | —                          | Active PDF renders holding a Chromium slot |
| `pdf_render_queue_depth`              | gauge     | —                          | PDF renders waiting for a slot             |
| `pdf_render_queue_rejections_total`   | counter   | —                          | PDF renders rejected by the bounded queue  |
| `nodejs_*`                            | mixed     | —                          | CPU, heap, GC, event-loop lag              |

The `route` label uses the **matched route pattern** (`/api/v1/users/:id`), not the
raw URL. Labeling by raw URL is the classic Prometheus cardinality outage —
every id would create a new time series.

Example alerts to build on:

```promql
# 5xx rate above 1%
sum(rate(http_requests_total{status_code=~"5.."}[5m]))
  / sum(rate(http_requests_total[5m])) > 0.01

# p99 latency above 1s
histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket[5m])) by (le)) > 1
```

---

## Project layout

```
├── server.ts                     # bootstrap: DB → listen → signals → drain
├── src/
│   ├── app.ts                    # AppFactory (ordered middleware stack)
│   ├── config/
│   │   ├── env.ts                # validated, frozen env
│   │   ├── env/schema.ts         # the contract for every variable
│   │   ├── env/primitives.ts     # EnvPrimitives: port/int/bool/duration/list
│   │   ├── cloudinary.ts         # Cloudinary settings, read once
│   │   ├── firebase.ts           # Firebase service account, read once
│   │   └── db.ts                 # Mongoose connection lifecycle
│   ├── middleware/               # one class per concern
│   │   ├── request-context.middleware.ts   # AsyncLocalStorage + request id
│   │   ├── http-logger.middleware.ts       # pino-http access logs
│   │   ├── request-timeout.middleware.ts   # per-request budget
│   │   ├── not-found.middleware.ts         # 404 as an AppError
│   │   └── error.middleware.ts             # the only error responder
│   ├── modules/                  # feature-first
│   │   ├── health/               # controller + query
│   │   ├── media/                # model, repository, upload/delete lifecycle
│   │   └── notifications/        # device tokens + FCM push service
│   ├── routes/index.ts           # mounts modules; `/api/v1` namespace
│   ├── repositories/             # BaseRepository (storage abstraction)
│   ├── shared/
│   │   ├── errors/               # AppError hierarchy + ErrorNormalizer
│   │   ├── http/                 # envelope types + ApiResponse
│   │   ├── media/                # Cloudinary adapter + public-id parsing
│   │   ├── identity.ts           # service name (logs, Mongo appName)
│   │   └── lifecycle.ts          # shutdown flag
│   └── utils/                    # logger, mailer, http server helpers, async handler
└── tests/{unit,integration}/
```

**Rule of thumb:** `shared/` is domain-free and importable anywhere; `utils/` holds
infrastructure wrappers; `modules/` owns business behaviour; `middleware/` is
Express-specific.

---

## Response contract

**Success**

```json
{
  "success": true,
  "statusCode": 201,
  "message": "User created",
  "data": { "id": "..." }
}
```

**Failure**

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "Validation failed",
    "requestId": "9f2c…",
    "errors": [{ "field": "email", "message": "Invalid email" }]
  }
}
```

Clients should branch on `error.code`, never on `error.message`. 5xx messages are
always replaced with `Internal server error`; the real cause is only logged.

---

## How to add a feature

Using `users` as the example.

**1. Model** — `src/modules/users/models/user.model.ts`

```ts
import { Schema, model, type InferSchemaType } from "mongoose";

const userSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, required: true, minlength: 2 },
  },
  { timestamps: true },
);

export type UserDoc = InferSchemaType<typeof userSchema>;
export const UserModel = model("User", userSchema);
```

**2. Repository** — extend `BaseRepository`

```ts
import { BaseRepository } from "@repositories/base.repository.js";
import { UserModel, type UserDoc } from "@modules/users/models/user.model.js";

class UserRepository extends BaseRepository<UserDoc> {
  constructor() {
    super(UserModel);
  }
}
export const userRepository = new UserRepository();
```

**3. Validation** — `src/modules/users/validations/user.validation.ts`

```ts
import { z } from "zod";

export const createUserSchema = z.object({
  email: z.email(),
  name: z.string().min(2).max(80),
});

export type CreateUserInput = z.infer<typeof createUserSchema>;
```

**4. Service** — business rules, no `req`/`res`

```ts
export class UserService {
  public static async create(input: CreateUserInput) {
    if (await userRepository.exists({ email: input.email })) {
      throw new ConflictError("Email already registered", { code: ErrorCode.DUPLICATE_KEY });
    }
    return userRepository.create(input);
  }
}
```

**5. Controller + router**

```ts
import { Router } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { asyncHandler } from "@utils/async.handler.js";

const router = Router();

router.post(
  "/",
  asyncHandler(async (req, res) => {
    const input = createUserSchema.parse(req.body); // ZodError → 400 automatically
    const user = await UserService.create(input);
    ApiResponse.created(res, user, "User created");
  }),
);

export const usersRouter = router;
```

**6. Mount it** in `src/routes/index.ts`

```ts
router.use("/api/v1/users", usersRouter);
```

Registered modules automatically inherit logging, timeouts, rate limiting, 404s
and the error envelope.

---

## Environment variables

| Variable                    | Default                       | Notes                                   |
| --------------------------- | ----------------------------- | --------------------------------------- |
| `NODE_ENV`                  | `development`                 | `development` \| `test` \| `production` |
| `PORT`                      | `5000`                        | 1–65535                                 |
| `HOST`                      | `0.0.0.0`                     |                                         |
| `MONGODB_URI`               | —                             | **Required**; must start with `mongodb` |
| `LOG_LEVEL`                 | `debug` (dev) / `info` (prod) | incl. `silent`                          |
| `CORS_ORIGINS`              | _(empty → same-origin only)_  | comma-separated                         |
| `REQUEST_TIMEOUT_MS`        | `15s`                         | accepts `500ms`, `30s`, `5m`            |
| `RATE_LIMIT_WINDOW_MS`      | `60s`                         |                                         |
| `RATE_LIMIT_MAX`            | `120`                         | per IP per window                       |
| `BODY_LIMIT`                | `1mb`                         |                                         |
| `TRUST_PROXY`               | `0`                           | number of proxies in front of the app   |
| `METRICS_ENABLED`           | `true` (non-prod) / `false`   | mounts `/metrics` and `/docs`           |
| `UPLOAD_CONCURRENCY`        | `4`                           | concurrent upload requests (1-16)       |
| `PDF_RENDER_CONCURRENCY`    | `2`                           | concurrent Chromium renders (1-8)       |
| `SMTP_HOST`                 | —                             | optional; enables email when set        |
| `SMTP_PORT`                 | `587`                         | 587 STARTTLS / 465 implicit TLS         |
| `SMTP_SECURE`               | `false`                       | `true` for port 465                     |
| `SMTP_USERNAME`             | —                             | mailbox login (Gmail address)           |
| `SMTP_PASSWORD`             | —                             | Gmail App Password, not the login one   |
| `EMAIL_FROM`                | `SMTP_USERNAME`               | default `From` header                   |
| `CLOUDINARY_CLOUD_NAME`     | —                             | optional; enables uploads when set      |
| `CLOUDINARY_API_KEY`        | —                             |                                         |
| `CLOUDINARY_API_SECRET`     | —                             |                                         |
| `CLOUDINARY_FOLDER`         | `scopewise`                   | root folder; also the delete fence      |
| `MEDIA_CLEANUP_INTERVAL_MS` | `15m`                         | retry unconfirmed deletes; `0` disables |
| `FIREBASE_PROJECT_ID`       | —                             | optional; enables push when complete    |
| `FIREBASE_CLIENT_EMAIL`     | —                             | service-account email                   |
| `FIREBASE_PRIVATE_KEY`      | —                             | quoted key with literal `\n` escapes    |

---

## Request-scoped logging

Every request gets a `requestId` (inbound `X-Request-Id` honoured if well-formed),
propagated through the whole async call chain via `AsyncLocalStorage` and echoed in
the response header. Use `reqLogger()` anywhere inside a request — service,
repository, anywhere — and the id is attached automatically:

```ts
import { reqLogger } from "@middleware/request-context.middleware.js";

reqLogger().info({ orderId }, "order created");
// {"level":30,"requestId":"9f2c…","orderId":"…","msg":"order created"}
```

After authentication, call `RequestContextStore.setUserId(id)` and every
subsequent log line also carries `userId`.

---

## Deployment notes

- **Health probes:** point _liveness_ at `/health/live` (never touches the DB) and
  _readiness_ at `/health/ready`. Using readiness for liveness causes restart
  loops when the DB blips.
- **Graceful shutdown:** the app drains for 5 s in production, then closes the
  HTTP server and MongoDB, with a forced-exit watchdog. Set the process
  manager's stop timeout (systemd `TimeoutStopSec`, PM2 `kill_timeout`) above 65 s.
- **Replica set:** `NODE_ENV=production` refuses to start against a standalone
  MongoDB. Set it up before deploying.
- **Indexes:** `autoIndex` is disabled in production. Create indexes explicitly
  (e.g. a migration script) during deploy. For media that means the unique
  `publicId` index and `{ status: 1, updatedAt: 1 }` used by the cleanup sweep;
  for push, the unique `token` index and `{ ownerId: 1, active: 1 }`.

---

## Troubleshooting

### `Unsafe assignment of an error typed value`

This is a **resolution** failure in the editor's type service — not a runtime
problem and not a gap in the Zod schemas. `env` has a concrete inferred type
(and `pnpm typecheck` proves it); typed lint only reports "error typed values"
when its TypeScript program failed to load the project. Usual causes: the
editor opened a subfolder instead of the repo root, its program was cached
before a new file or dependency was installed, or it uses a different
TypeScript than `node_modules/typescript`.

Fix, in order:

1. `pnpm install`
2. `pnpm check:types`
3. `pnpm lint` — it must be clean
4. Restart the editor's TS/ESLint server with the repo root as the workspace
   (VS Code: _Developer: Restart TS Server_; Zed: restart the language server
   or the window). `.vscode/settings.json` already pins the workspace SDK.

The same applies to the two `@typescript-eslint/no-unsafe-*` messages below.

### `Unsafe call of a type that could not be resolved` (`no-unsafe-call`)

This is almost never a code problem. It means TypeScript could not find the
**type declarations** for an imported package, so the import became `any` — and
calling an `any` is what the rule reports.

Example: `app.use(compression())` flags even though the code is correct.

### `Unexpected iterable of non-Promise (non-"Thenable") values passed to promise aggregator` (`await-thenable`)

Same root cause, different rule. Typed lint inspects each element of a
`Promise.race([...])` / `Promise.all([...])` array and reports any element whose
type resolved to `any` — even when that element really is a `Promise`.

Example: `Promise.race([logger.flush(), delay(500)])` flags if `@types/node`
fails to resolve, because `delay()` from `node:timers/promises` then has no type.

Both errors mean: **fix the installed types, not the code.**

Diagnose:

```bash
pnpm check:types            # missing @types/* packages AND @types/node version drift
npx tsc --noEmit            # shows "TS7016: Could not find a declaration file for module 'x'"
```

Usual causes:

| Cause                                             | Fix                                      |
| ------------------------------------------------- | ---------------------------------------- |
| Installed with `--prod` (devDependencies skipped) | `pnpm install`                           |
| Interrupted / stale `node_modules`                | `rm -rf node_modules && pnpm install`    |
| The `@types/x` package was never added            | `pnpm add -D @types/x`                   |
| `@types/node` major ≠ supported Node major        | `pnpm add -D @types/node@^<major>`       |
| Editor using a different tsconfig                 | open the repo root, reload the TS server |

`pnpm verify` runs `pnpm check:types` first for exactly this reason, and CI runs
it immediately after install so a bad dependency tree fails fast and loudly.

---

## License

MIT
