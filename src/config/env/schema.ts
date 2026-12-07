import { z } from "zod";
import { EnvPrimitives } from "@config/env/primitives.js";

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

        /** Max JSON body size, e.g. `1mb`. */
        BODY_LIMIT: z.string().trim().min(1).default("1mb"),

        /** Trust N reverse proxies (needed for correct client IPs behind a LB). */
        TRUST_PROXY: EnvPrimitives.integer(0, { min: 0 }),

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
    })
    .superRefine((data, ctx) => {
        const credentials = [data.SMTP_HOST, data.SMTP_USERNAME, data.SMTP_PASSWORD];
        const configured = credentials.filter(Boolean).length;
        if (configured !== 0 && configured !== credentials.length) {
            ctx.addIssue({
                code: "custom",
                path: ["SMTP_HOST"],
                message: "SMTP_HOST, SMTP_USERNAME and SMTP_PASSWORD must be set together",
            });
        }
    });

export type RawEnv = z.infer<typeof envSchema>;
