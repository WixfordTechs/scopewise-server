import type { Request } from "express";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { getRequestId } from "@middleware/request-context.middleware.js";
import { LogRateLimiter } from "@utils/log-rate-limit.js";
import { logger } from "@utils/logger.js";

/** Audiences are a closed enum; the metric and log share it. */
export type AuthAudience = "staff" | "user";

/**
 * Bounded failure taxonomy. Adding a case is a code change, never a value
 * taken from the request, which is what keeps cardinality and log content
 * safe.
 */
export type AuthFailureReason =
    | "missing_token"
    | "invalid_token"
    | "forbidden"
    | "bff_auth"
    | "invalid_credentials"
    | "unavailable";

/**
 * Reasons that indicate a misconfiguration or an active credential attack.
 * They log at `warn` (bounded by {@link authFailureLogLimiter}); routine token
 * rejections stay at `debug` so bot traffic cannot flood production logs.
 */
const warn_reasons: ReadonlySet<AuthFailureReason> = new Set<AuthFailureReason>([
    "invalid_credentials",
    "bff_auth",
    "unavailable",
    "forbidden",
]);

/**
 * Per (audience, reason) log budget. The metric counter is *not* limited —
 * only the log line. 20 lines/minute/key is enough to see a burst, far below
 * what a scanning tool can generate.
 */
export const authFailureLogLimiter = new LogRateLimiter({
    windowMs: 60_000,
    maxPerWindow: 20,
});

/**
 * Allow-listed log fields only. Identity, email, IP, user agent, header
 * values, token fragments and error messages are deliberately absent: an
 * authentication failure log must be safe to ship to any sink.
 */
export interface AuthFailureContext {
    readonly method?: string;
    readonly route?: string;
    readonly requestId?: string;
}

const max_route_length = 200;

/** Derives the bounded route pattern (never the concrete URL) from a request. */
export const authFailureContextFromRequest = (req: Request): AuthFailureContext => {
    const pattern = (req.route as { path?: string } | undefined)?.path;
    const route = pattern ? `${req.baseUrl}${pattern}` : req.baseUrl || "unmatched";
    const requestId = getRequestId(undefined);
    return {
        method: req.method,
        route: route.slice(0, max_route_length),
        ...(requestId !== undefined && { requestId }),
    };
};

export interface AuthFailureOutcome {
    readonly counted: boolean;
    readonly logged: boolean;
}

/**
 * Single entry point for authentication/authorization failure observability.
 *
 * Always increments `auth_failures_total{audience,reason}` exactly once, and
 * emits one bounded structured line. Callers must not construct metric labels
 * or log fields themselves, so no caller can leak a credential into a log or
 * a user value into a metric.
 */
export const recordAuthFailure = (
    audience: AuthAudience,
    reason: AuthFailureReason,
    context: AuthFailureContext = {},
): AuthFailureOutcome => {
    MetricsRegistry.get().authFailuresTotal.inc({ audience, reason });

    const decision = authFailureLogLimiter.take(`${audience}:${reason}`);
    if (!decision.allowed) return { counted: true, logged: false };

    const bindings: Record<string, unknown> = {
        audience,
        reason,
        ...(context.method !== undefined && { method: context.method.slice(0, 16) }),
        ...(context.route !== undefined && { route: context.route.slice(0, max_route_length) }),
        ...(context.requestId !== undefined && { requestId: context.requestId.slice(0, 64) }),
        ...(decision.suppressed > 0 && { suppressed: decision.suppressed }),
    };

    if (warn_reasons.has(reason)) {
        logger.warn(bindings, "authentication failure");
    } else {
        logger.debug(bindings, "authentication failure");
    }
    return { counted: true, logged: true };
};
