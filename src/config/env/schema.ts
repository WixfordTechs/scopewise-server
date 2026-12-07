import { z } from "zod";
import { EnvPrimitives } from "@config/env/primitives.js";

/**
 * The complete, validated contract for process configuration.
 *
 * Adding a variable: add it here with a default or `.optional()`, document it
 * in `.env.example`, and it becomes typed everywhere via `Env`.
 */
export const envSchema = z.object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),

    PORT: EnvPrimitives.port(5_000),
    HOST: z.string().trim().min(1).default("0.0.0.0"),

    // `silent` is a valid pino level and is useful in tests/CI.
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).optional(),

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
});

export type RawEnv = z.infer<typeof envSchema>;
