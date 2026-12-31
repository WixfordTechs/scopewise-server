import { z } from "zod";
import { isIP } from "node:net";
import { EnvPrimitives } from "@config/env/primitives.js";
import {
    payment_provider_id_pattern,
    payment_provider_ids,
} from "@modules/money/payment.constants.js";

/** True when some, but not all, of a required-together group is present. */
const isPartiallySet = (values: readonly unknown[]): boolean => {
    const present = values.filter(Boolean).length;
    return present !== 0 && present !== values.length;
};

const proxy_names = ["loopback", "linklocal", "uniquelocal"];

const isProxyEntry = (entry: string): boolean => {
    if (proxy_names.includes(entry)) return true;
    const [address, prefix, ...rest] = entry.split("/");
    if (rest.length > 0 || !address) return false;
    const version = isIP(address);
    if (version === 0) return false;
    if (prefix === undefined) return true;
    const bits = Number(prefix);
    return /^\d+$/.test(prefix) && bits <= (version === 4 ? 32 : 128);
};

/**
 * A hop count (`1`) or a list of trusted proxies (`loopback, 10.0.0.0/8`). The list form is the
 * safer choice when the number of hops can change, such as behind a CDN and a load balancer.
 */
const trustProxy = z.preprocess(
    (raw) => (raw === undefined || raw === "" ? 0 : raw),
    z.union([
        z.coerce.number().int().min(0),
        z
            .string()
            .trim()
            .refine(
                (value) => value.split(",").every((entry) => isProxyEntry(entry.trim())),
                "must be a number of hops or a list of IPs, CIDR ranges, loopback, linklocal, uniquelocal",
            ),
    ]),
);

/**
 * The complete, validated contract for process configuration.
 *
 * Adding a variable: add it here with a default or `.optional()`, document it
 * in `.env.example`, and it becomes typed everywhere via `Env`.
 */
export const envSchema = z
    .object({
        NODE_ENV: z.enum(["development", "test", "production"]).default("development"),

        PORT: EnvPrimitives.port(5_000),
        HOST: z.string().trim().min(1).default("0.0.0.0"),

        // `silent` is a valid pino level and is useful in tests/CI.
        LOG_LEVEL: z
            .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
            .optional(),

        MONGODB_URI: z
            .string()
            .trim()
            .min(1, { message: "mongodb uri is required" })
            .startsWith("mongodb", { message: "mongodb uri must start with mongodb" }),

        /** Comma-separated allow-list for CORS. Empty disables cross-origin access. */
        CORS_ORIGINS: EnvPrimitives.stringList([]),

        /**
         * Per-request timeout enforced by the timeout middleware.
         * Accepts `15000` or `15s`.
         */
        REQUEST_TIMEOUT_MS: EnvPrimitives.duration(15_000),

        /** Global rate limit window and max requests per window per IP. */
        RATE_LIMIT_WINDOW_MS: EnvPrimitives.duration(60_000),
        RATE_LIMIT_MAX: EnvPrimitives.integer(120, { min: 1 }),

        /**
         * Per-IP budget for read-only (GET/HEAD) requests, per window. One project card reads its
         * sections separately (tasks, files, payments, refunds, agreement, activity, changes,
         * disputes, compare), so ordinary navigation would otherwise spend the mutation budget.
         * Still a bounded budget: excess reads are refused with 429.
         */
        RATE_LIMIT_READ_MAX: EnvPrimitives.integer(600, { min: 1 }),

        /** Backing store for per-route limiters; use `mongo` when running several instances. */
        RATE_LIMIT_STORE: z.enum(["memory", "mongo"]).default("memory"),

        /** Max JSON body size, e.g. `1mb`. */
        BODY_LIMIT: z.string().trim().min(1).default("1mb"),

        /**
         * How many upload requests may be parsed, scanned and stored concurrently. Each upload can hold up to
         * the 10 MB file limit in memory, so excess requests are rejected with 503 before their body is buffered.
         */
        UPLOAD_CONCURRENCY: EnvPrimitives.integer(4, { min: 1, max: 16 }),

        /**
         * Refuse to start when a declared index is missing (default on in production, where
         * indexes are a deploy step). Unique indexes carry data rules, so a gap is not safe.
         */
        INDEX_CHECK_ON_START: EnvPrimitives.boolean(
            (process.env.NODE_ENV ?? "development") === "production",
        ),

        /**
         * Which proxies in front of the API are trusted to report the client address
         * (`X-Forwarded-For`): a number of hops, or a list such as `loopback, 10.0.0.0/8`.
         * `0` means connected directly. A wrong value either puts every visitor behind one
         * IP or lets visitors choose their own, so see docs/hosting-and-proxies.md.
         */
        TRUST_PROXY: trustProxy,

        /**
         * Expose `/metrics` and `/docs`. Both reveal internal structure.
         * Defaults to on outside production and off inside it — enable explicitly
         * when the endpoints sit behind a private network.
         */
        METRICS_ENABLED: EnvPrimitives.boolean(
            (process.env.NODE_ENV ?? "development") !== "production",
        ),

        /**
         * Outgoing SMTP. Optional as a group: while host, username and password
         * are all unset, email delivery is disabled and the app still boots.
         * Gmail needs an App Password, not the account password.
         */
        SMTP_HOST: z.string().trim().min(1).optional(),
        /** 587 uses STARTTLS (default); 465 uses implicit TLS. */
        SMTP_PORT: EnvPrimitives.port(587),
        /** `true` for implicit TLS on 465, `false` to upgrade via STARTTLS on 587. */
        SMTP_SECURE: EnvPrimitives.boolean(false),
        SMTP_USERNAME: z.string().trim().min(1).optional(),
        SMTP_PASSWORD: z.string().min(1).optional(),
        /** Default `From` header; falls back to `SMTP_USERNAME`. */
        EMAIL_FROM: z.string().trim().min(1).optional(),

        /**
         * Cloudinary media storage. Optional as a group: while all three are
         * unset, uploads are refused with 503 and the app still boots.
         */
        CLOUDINARY_CLOUD_NAME: z.string().trim().min(1).optional(),
        CLOUDINARY_API_KEY: z.string().trim().min(1).optional(),
        CLOUDINARY_API_SECRET: z.string().min(1).optional(),
        /**
         * Root folder for every upload. It is also the ownership boundary:
         * deletes are refused for any public id outside it, so one deployment
         * cannot erase another's files.
         */
        CLOUDINARY_FOLDER: z
            .string()
            .trim()
            .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*(\/[A-Za-z0-9_-]+)*$/, {
                message: "must be a plain folder path such as scopewise or scopewise/media",
            })
            .default("scopewise"),
        /**
         * How often unconfirmed deletions are retried. `0` disables the sweep.
         * Accepts `15m`, `900000`, …
         */
        MEDIA_CLEANUP_INTERVAL_MS: EnvPrimitives.duration(15 * 60_000),

        /**
         * How often files nobody attached are looked for. The rule is seven days of age (N-FILE-01), so a daily pass
         * with a six-hour interval is already generous; `0` turns the job off.
         */
        FILE_SWEEP_INTERVAL_MS: EnvPrimitives.duration(6 * 60 * 60_000),

        /**
         * How long a project file's signed download link lasts (X-FILE-02 private delivery). Every read of a file
         * mints a fresh link, so a screen never holds one longer than a click. Kept short on purpose.
         */
        FILE_URL_TTL_SECONDS: EnvPrimitives.integer(300, { min: 30, max: 3_600 }),

        /**
         * Malware scanning (X-FILE-01, decided 2026-12-19): self-hosted ClamAV (`clamd`). Set either a Unix socket
         * (`CLAMD_SOCKET`) or a TCP host (`CLAMD_HOST`, with `CLAMD_PORT`), never both. When neither is set,
         * production uploads fail closed with 503; development and tests use a deterministic EICAR-only scanner.
         */
        CLAMD_SOCKET: z.string().trim().min(1).optional(),
        CLAMD_HOST: z.string().trim().min(1).optional(),
        CLAMD_PORT: EnvPrimitives.port(3310),
        /** Per-file scan budget; keep it under `REQUEST_TIMEOUT_MS` so a slow scanner cannot outlive the request. */
        CLAMD_TIMEOUT_MS: EnvPrimitives.duration(10_000),

        /**
         * D9: the Chromium binary the deployment provides for rendering PDFs (`puppeteer-core` ships no browser).
         * Unset turns PDF rendering off and the route answers 503; the rest of the product is unaffected.
         */
        CHROMIUM_EXECUTABLE_PATH: z.string().trim().min(1).optional(),

        /**
         * How many PDF renders may run one Chromium process at a time. Each browser is launched per render and
         * costs a few hundred MB of RSS, so this is bounded explicitly instead of by request concurrency.
         */
        PDF_RENDER_CONCURRENCY: EnvPrimitives.integer(2, { min: 1, max: 8 }),

        /**
         * Firebase Cloud Messaging. Optional as a group: without credentials
         * push notifications are skipped and the app still boots.
         */
        FIREBASE_PROJECT_ID: z.string().trim().min(1).optional(),
        FIREBASE_CLIENT_EMAIL: z.string().trim().min(1).optional(),
        /**
         * Service-account private key. `.env` files cannot hold real newlines,
         * so it is stored quoted with literal `\n` escapes and normalised on
         * read.
         */
        FIREBASE_PRIVATE_KEY: z.string().min(1).optional(),

        /**
         * AI provider (X-AI-01): any OpenAI-compatible chat endpoint. Optional as a group; without it AI stays off and
         * the deterministic estimate engine keeps working. `AI_MODEL` is the default model name, never hardcoded.
         */
        AI_BASE_URL: z.string().trim().url().optional(),
        AI_API_KEY: z.string().min(1).optional(),
        AI_MODEL: z.string().trim().min(1).max(80).optional(),
        AI_TIMEOUT_MS: EnvPrimitives.duration(60_000),

        /**
         * Email domains staff may be invited with (comma-separated, e.g.
         * `scopewise.app`, `@gmail.com`, or `*` for any). Required in production;
         * any domain is accepted elsewhere.
         */
        STAFF_ALLOWED_EMAIL_DOMAINS: EnvPrimitives.stringList([]),

        /** Admin app base URL used to build invite and reset links. */
        ADMIN_APP_URL: z.string().trim().url().default("http://localhost:5015"),

        /**
         * Shared secret the admin BFF sends on every staff API call. Required in
         * production; when unset elsewhere the staff routes refuse all requests.
         */
        STAFF_BFF_SECRET: z.string().min(32).optional(),

        /**
         * Key that encrypts staff TOTP secrets at rest (SA-27). Required in production;
         * development and tests fall back to a fixed key.
         */
        STAFF_2FA_ENCRYPTION_KEY: z.string().min(32).optional(),

        /**
         * Key for the one-way hash that replaces an email address in customer audit events, so a
         * deleted account leaves no address behind. Required in production; changing it stops
         * old hashes from matching new ones.
         */
        AUDIT_EMAIL_HASH_KEY: z.string().min(32).optional(),

        /**
         * Whether staff without 2FA must enrol at sign-in (SA-25). Defaults on in production
         * and off elsewhere; staff who already enrolled are always asked for a code.
         */
        STAFF_2FA_REQUIRED: z.preprocess(
            (v) => (v === "" ? undefined : v),
            z.stringbool().optional(),
        ),

        /** Google OAuth client id. Google sign-in answers 503 until it is set. */
        GOOGLE_CLIENT_ID: z.string().trim().min(1).optional(),

        /** Customer web app base URL used to build password-reset links. */
        WEB_APP_URL: z.string().trim().url().default("http://localhost:5014"),

        /**
         * Shared secret the web BFF sends on every customer auth call. Required in
         * production; when unset elsewhere the customer routes refuse all requests.
         */
        USER_BFF_SECRET: z.string().min(32).optional(),

        /**
         * Cloudflare Turnstile secret for public customer sign-up (UA-09). Checks are
         * skipped outside production and required in production.
         */
        TURNSTILE_SECRET_KEY: z.string().min(1).optional(),

        /**
         * Explicit Turnstile enforcement override for development/test. Defaults to
         * off outside production and always on in production (cannot be disabled).
         */
        CAPTCHA_ENFORCE: z.preprocess(
            (value) => (value === "" ? undefined : value),
            z.stringbool().optional(),
        ),

        /**
         * Hostnames Turnstile siteverify responses must name (comma-separated).
         * Optional; when non-empty, a response from any other hostname is refused.
         */
        TURNSTILE_EXPECTED_HOSTNAMES: EnvPrimitives.stringList([]),

        /** Password for the dev/test staff seed. Never read outside the seed command. */
        SEED_STAFF_PASSWORD: z.string().min(1).optional(),

        /**
         * ShurjoPay sandbox (local testing only). Optional as a complete group; never allowed in
         * production. SP_ENDPOINT must be the public sandbox host and SP_RETURN_URL must point at the
         * local web app return route. Real live credentials are not supported by this configuration.
         */
        SP_ENDPOINT: z.string().trim().url().optional(),
        SP_USERNAME: z.string().trim().min(1).optional(),
        SP_PASSWORD: z.string().trim().min(1).optional(),
        SP_PREFIX: z
            .string()
            .trim()
            .regex(/^[A-Za-z0-9]{1,5}$/, "SP_PREFIX must be 1-5 letters or digits")
            .optional(),
        SP_RETURN_URL: z.string().trim().url().optional(),

        /**
         * Payment provider configuration (provider-neutral). Empty enabled list means every configured
         * provider is enabled. PAYMENT_DEFAULT_PROVIDER is explicit when more than one provider is
         * enabled; without it, one enabled provider is used deterministically and multiple enabled
         * providers fail safely until a default is chosen.
         */
        PAYMENT_ENABLED_PROVIDERS: z.preprocess(
            (raw) =>
                raw === undefined || raw === ""
                    ? []
                    : typeof raw === "string"
                      ? raw
                            .split(",")
                            .map((entry) => entry.trim())
                            .filter(Boolean)
                      : raw,
            z.array(z.enum(payment_provider_ids)),
        ),
        PAYMENT_DEFAULT_PROVIDER: z.preprocess(
            (value) => (value === "" ? undefined : value),
            z.enum(payment_provider_ids).optional(),
        ),

        /**
         * Development / demo only (owner request): a VERIFIED sandbox payment funds its milestone, like a test
         * card in a provider's test mode, so the funded delivery path can be walked in the browser without real
         * money. Refused in production; it never opens the live gate (`paymentLiveReadiness`) and the fund keeps
         * the sandbox partner reference, so a live settlement can never be confused with it.
         */
        PAYMENT_SANDBOX_SETTLE: z
            .preprocess(
                (value) => (typeof value === "string" ? value.trim().toLowerCase() : value),
                z.enum(["yes", "no"]),
            )
            .default("no"),

        /**
         * Live payment activation (D-M14-01, approved conditionally 2026-12-29: "written legal clearance and
         * partner contract first"). Each value is an **attestation reference**, never a credential: it records
         * that a prerequisite exists. None of them exists yet, and live money stays disabled while any one is
         * missing — `NODE_ENV=production` alone never enables it and provider credentials alone never enable
         * it. The gate itself is `paymentLiveReadiness()` (see `docs/payment-live-activation.md`).
         */
        PAYMENT_LIVE_ACTIVATION: z.preprocess(
            (value) => (value === "" ? undefined : value),
            z.enum(["enabled"]).optional(),
        ),
        PAYMENT_LIVE_PROVIDER: z
            .string()
            .trim()
            .regex(payment_provider_id_pattern, "PAYMENT_LIVE_PROVIDER must be a provider id")
            .optional(),
        PAYMENT_LIVE_PARTNER_CONTRACT_REF: z.string().trim().min(3).max(120).optional(),
        PAYMENT_LIVE_LEGAL_CLEARANCE_REF: z.string().trim().min(3).max(120).optional(),
        PAYMENT_LIVE_KYC_DELEGATION: z.preprocess(
            (value) => (value === "" ? undefined : value),
            z.enum(["confirmed"]).optional(),
        ),
        PAYMENT_LIVE_FEES_APPROVED_REF: z.string().trim().min(3).max(120).optional(),
        PAYMENT_LIVE_INVOICE_CONFIG_APPROVED_REF: z.string().trim().min(3).max(120).optional(),
    })
    .superRefine((data, ctx) => {
        for (const origin of data.CORS_ORIGINS) {
            const parsed = (() => {
                try {
                    return new URL(origin);
                } catch {
                    return null;
                }
            })();
            if (
                origin === "*" ||
                parsed === null ||
                !["http:", "https:"].includes(parsed.protocol)
            ) {
                ctx.addIssue({
                    code: "custom",
                    path: ["CORS_ORIGINS"],
                    message: "CORS_ORIGINS entries must be explicit http(s) origins, never *",
                });
                break;
            }
            if (data.NODE_ENV === "production" && parsed.protocol !== "https:") {
                ctx.addIssue({
                    code: "custom",
                    path: ["CORS_ORIGINS"],
                    message: "CORS_ORIGINS must use https in production",
                });
                break;
            }
        }

        if (data.NODE_ENV === "production" && !data.WEB_APP_URL.startsWith("https://")) {
            ctx.addIssue({
                code: "custom",
                path: ["WEB_APP_URL"],
                message: "WEB_APP_URL must be https in production",
            });
        }

        if (data.NODE_ENV === "production" && !data.ADMIN_APP_URL.startsWith("https://")) {
            ctx.addIssue({
                code: "custom",
                path: ["ADMIN_APP_URL"],
                message: "ADMIN_APP_URL must be https in production",
            });
        }

        if (data.NODE_ENV === "production" && data.STAFF_ALLOWED_EMAIL_DOMAINS.length === 0) {
            ctx.addIssue({
                code: "custom",
                path: ["STAFF_ALLOWED_EMAIL_DOMAINS"],
                message: "STAFF_ALLOWED_EMAIL_DOMAINS is required in production",
            });
        }

        if (data.NODE_ENV === "production" && !data.STAFF_BFF_SECRET) {
            ctx.addIssue({
                code: "custom",
                path: ["STAFF_BFF_SECRET"],
                message: "STAFF_BFF_SECRET is required in production",
            });
        }

        if (data.NODE_ENV === "production" && !data.STAFF_2FA_ENCRYPTION_KEY) {
            ctx.addIssue({
                code: "custom",
                path: ["STAFF_2FA_ENCRYPTION_KEY"],
                message: "STAFF_2FA_ENCRYPTION_KEY is required in production",
            });
        }

        if (data.NODE_ENV === "production" && !data.AUDIT_EMAIL_HASH_KEY) {
            ctx.addIssue({
                code: "custom",
                path: ["AUDIT_EMAIL_HASH_KEY"],
                message: "AUDIT_EMAIL_HASH_KEY is required in production",
            });
        }

        if (data.NODE_ENV === "production" && data.STAFF_2FA_REQUIRED === false) {
            ctx.addIssue({
                code: "custom",
                path: ["STAFF_2FA_REQUIRED"],
                message: "STAFF_2FA_REQUIRED cannot be false in production",
            });
        }

        if (data.NODE_ENV === "production" && !data.USER_BFF_SECRET) {
            ctx.addIssue({
                code: "custom",
                path: ["USER_BFF_SECRET"],
                message: "USER_BFF_SECRET is required in production",
            });
        }

        if (data.NODE_ENV === "production" && !data.TURNSTILE_SECRET_KEY) {
            ctx.addIssue({
                code: "custom",
                path: ["TURNSTILE_SECRET_KEY"],
                message: "TURNSTILE_SECRET_KEY is required in production",
            });
        }

        if (data.NODE_ENV === "production" && data.CAPTCHA_ENFORCE === false) {
            ctx.addIssue({
                code: "custom",
                path: ["CAPTCHA_ENFORCE"],
                message: "CAPTCHA_ENFORCE cannot be false in production",
            });
        }

        if (data.CAPTCHA_ENFORCE === true && !data.TURNSTILE_SECRET_KEY) {
            ctx.addIssue({
                code: "custom",
                path: ["TURNSTILE_SECRET_KEY"],
                message: "TURNSTILE_SECRET_KEY is required when CAPTCHA_ENFORCE is true",
            });
        }

        if (isPartiallySet([data.SMTP_HOST, data.SMTP_USERNAME, data.SMTP_PASSWORD])) {
            ctx.addIssue({
                code: "custom",
                path: ["SMTP_HOST"],
                message: "SMTP_HOST, SMTP_USERNAME and SMTP_PASSWORD must be set together",
            });
        }

        // Port 465 is implicit TLS: `secure: false` there means the client
        // would start a plaintext session against a TLS port and every send
        // fails at runtime. Reject the combination at boot instead.
        if (data.SMTP_SECURE === false && data.SMTP_PORT === 465) {
            ctx.addIssue({
                code: "custom",
                path: ["SMTP_SECURE"],
                message: "SMTP_SECURE must be true for SMTP_PORT 465 (implicit TLS)",
            });
        }

        if (
            isPartiallySet([
                data.CLOUDINARY_CLOUD_NAME,
                data.CLOUDINARY_API_KEY,
                data.CLOUDINARY_API_SECRET,
            ])
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["CLOUDINARY_CLOUD_NAME"],
                message:
                    "CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET must be set together",
            });
        }

        if (data.CLAMD_SOCKET && data.CLAMD_HOST) {
            ctx.addIssue({
                code: "custom",
                path: ["CLAMD_SOCKET"],
                message: "Set either CLAMD_SOCKET or CLAMD_HOST/CLAMD_PORT, not both",
            });
        }

        if (isPartiallySet([data.AI_BASE_URL, data.AI_API_KEY, data.AI_MODEL])) {
            ctx.addIssue({
                code: "custom",
                path: ["AI_BASE_URL"],
                message: "AI_BASE_URL, AI_API_KEY and AI_MODEL must be set together",
            });
        }

        if (
            isPartiallySet([
                data.FIREBASE_PROJECT_ID,
                data.FIREBASE_CLIENT_EMAIL,
                data.FIREBASE_PRIVATE_KEY,
            ])
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["FIREBASE_PROJECT_ID"],
                message:
                    "FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY must be set together",
            });
        }

        const spGroup = [
            data.SP_ENDPOINT,
            data.SP_USERNAME,
            data.SP_PASSWORD,
            data.SP_PREFIX,
            data.SP_RETURN_URL,
        ];
        if (isPartiallySet(spGroup)) {
            ctx.addIssue({
                code: "custom",
                path: ["SP_ENDPOINT"],
                message:
                    "SP_ENDPOINT, SP_USERNAME, SP_PASSWORD, SP_PREFIX and SP_RETURN_URL must be set together",
            });
        }
        if (spGroup.some(Boolean) && data.NODE_ENV === "production") {
            ctx.addIssue({
                code: "custom",
                path: ["SP_ENDPOINT"],
                message: "ShurjoPay sandbox configuration is not allowed in production",
            });
        }
        if (
            data.SP_ENDPOINT &&
            data.SP_ENDPOINT.replace(/\/+$/, "") !== "https://sandbox.shurjopayment.com"
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["SP_ENDPOINT"],
                message:
                    "SP_ENDPOINT must be the ShurjoPay sandbox endpoint (https://sandbox.shurjopayment.com)",
            });
        }
        if (data.SP_RETURN_URL) {
            const returnUrl = (() => {
                try {
                    return new URL(data.SP_RETURN_URL);
                } catch {
                    return null;
                }
            })();
            if (returnUrl === null || !["localhost", "127.0.0.1"].includes(returnUrl.hostname)) {
                ctx.addIssue({
                    code: "custom",
                    path: ["SP_RETURN_URL"],
                    message:
                        "SP_RETURN_URL must point to the local web app (localhost or 127.0.0.1)",
                });
            }
        }

        const spConfigured = spGroup.every(Boolean);
        if (data.PAYMENT_ENABLED_PROVIDERS.includes("shurjopay") && !spConfigured) {
            ctx.addIssue({
                code: "custom",
                path: ["PAYMENT_ENABLED_PROVIDERS"],
                message:
                    "ShurjoPay is enabled but SP_ENDPOINT, SP_USERNAME, SP_PASSWORD, SP_PREFIX and SP_RETURN_URL are not configured",
            });
        }
        if (data.PAYMENT_DEFAULT_PROVIDER === "shurjopay" && !spConfigured) {
            ctx.addIssue({
                code: "custom",
                path: ["PAYMENT_DEFAULT_PROVIDER"],
                message:
                    "PAYMENT_DEFAULT_PROVIDER shurjopay requires the SP_* sandbox configuration",
            });
        }
        if (data.PAYMENT_LIVE_ACTIVATION === "enabled") {
            const missing = [
                ["PAYMENT_LIVE_PROVIDER", data.PAYMENT_LIVE_PROVIDER],
                ["PAYMENT_LIVE_PARTNER_CONTRACT_REF", data.PAYMENT_LIVE_PARTNER_CONTRACT_REF],
                ["PAYMENT_LIVE_LEGAL_CLEARANCE_REF", data.PAYMENT_LIVE_LEGAL_CLEARANCE_REF],
                ["PAYMENT_LIVE_KYC_DELEGATION", data.PAYMENT_LIVE_KYC_DELEGATION],
                ["PAYMENT_LIVE_FEES_APPROVED_REF", data.PAYMENT_LIVE_FEES_APPROVED_REF],
                [
                    "PAYMENT_LIVE_INVOICE_CONFIG_APPROVED_REF",
                    data.PAYMENT_LIVE_INVOICE_CONFIG_APPROVED_REF,
                ],
            ]
                .filter(([, value]) => !value)
                .map(([name]) => name);
            if (missing.length > 0) {
                ctx.addIssue({
                    code: "custom",
                    path: ["PAYMENT_LIVE_ACTIVATION"],
                    message: `PAYMENT_LIVE_ACTIVATION=enabled requires every prerequisite reference first (missing: ${missing.join(", ")})`,
                });
            }
        }

        if (
            data.PAYMENT_DEFAULT_PROVIDER &&
            data.PAYMENT_ENABLED_PROVIDERS.length > 0 &&
            !data.PAYMENT_ENABLED_PROVIDERS.includes(data.PAYMENT_DEFAULT_PROVIDER)
        ) {
            ctx.addIssue({
                code: "custom",
                path: ["PAYMENT_DEFAULT_PROVIDER"],
                message: "PAYMENT_DEFAULT_PROVIDER must be listed in PAYMENT_ENABLED_PROVIDERS",
            });
        }

        if (data.NODE_ENV === "production" && data.PAYMENT_SANDBOX_SETTLE === "yes") {
            ctx.addIssue({
                code: "custom",
                path: ["PAYMENT_SANDBOX_SETTLE"],
                message:
                    "PAYMENT_SANDBOX_SETTLE is a development/demo setting and is refused in production",
            });
        }
    });

export type RawEnv = z.infer<typeof envSchema>;
