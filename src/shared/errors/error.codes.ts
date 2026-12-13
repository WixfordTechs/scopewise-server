/**
 * Stable, machine-readable error identifiers and the single code → HTTP status mapping.
 *
 * Clients branch on `code`, never on `message`. Adding a code is backwards
 * compatible; changing or repurposing one is a breaking API change
 * (N-DATA-01d, approved by the owner 2026-12-13).
 *
 * This module is a leaf: it imports nothing, so `app.error.ts` can depend on it
 * without a cycle. Do not build a second registry anywhere else.
 */
export const ErrorCode = {
    // 400
    VALIDATION_FAILED: "VALIDATION_FAILED",
    BAD_REQUEST: "BAD_REQUEST",
    INVALID_ID: "INVALID_ID",
    INVALID_TOKEN: "INVALID_TOKEN",
    CAPTCHA_FAILED: "CAPTCHA_FAILED",
    IDEMPOTENCY_KEY_REQUIRED: "IDEMPOTENCY_KEY_REQUIRED",
    // 401 / 403
    UNAUTHORIZED: "UNAUTHORIZED",
    INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
    TOKEN_EXPIRED: "TOKEN_EXPIRED",
    FORBIDDEN: "FORBIDDEN",
    EMAIL_NOT_VERIFIED: "EMAIL_NOT_VERIFIED",
    // 404
    NOT_FOUND: "NOT_FOUND",
    ROUTE_NOT_FOUND: "ROUTE_NOT_FOUND",
    // 409 / 412 / 422
    CONFLICT: "CONFLICT",
    DUPLICATE_KEY: "DUPLICATE_KEY",
    VERSION_CONFLICT: "VERSION_CONFLICT",
    PRECONDITION_FAILED: "PRECONDITION_FAILED",
    UNPROCESSABLE_ENTITY: "UNPROCESSABLE_ENTITY",
    IDEMPOTENCY_KEY_REUSED: "IDEMPOTENCY_KEY_REUSED",
    // 408 / 429
    REQUEST_TIMEOUT: "REQUEST_TIMEOUT",
    RATE_LIMITED: "RATE_LIMITED",
    // 5xx
    INTERNAL_ERROR: "INTERNAL_ERROR",
    DATABASE_ERROR: "DATABASE_ERROR",
    SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * The authoritative code → status table.
 *
 * Typed as `Record<ErrorCode, number>`, so adding a code without a status — or
 * a status for a code that does not exist — does not compile. Tests assert the
 * table is complete and that every status is a valid HTTP error status.
 *
 * The idempotency codes (422/400) were added with the M2-T05 infrastructure;
 * their *use* on routes still awaits the N-DATA-01c operation-scope approval.
 */
export const error_status: Record<ErrorCode, number> = {
    VALIDATION_FAILED: 400,
    BAD_REQUEST: 400,
    INVALID_ID: 400,
    INVALID_TOKEN: 400,
    CAPTCHA_FAILED: 400,
    IDEMPOTENCY_KEY_REQUIRED: 400,
    UNAUTHORIZED: 401,
    INVALID_CREDENTIALS: 401,
    TOKEN_EXPIRED: 401,
    FORBIDDEN: 403,
    EMAIL_NOT_VERIFIED: 403,
    NOT_FOUND: 404,
    ROUTE_NOT_FOUND: 404,
    CONFLICT: 409,
    DUPLICATE_KEY: 409,
    VERSION_CONFLICT: 409,
    PRECONDITION_FAILED: 412,
    UNPROCESSABLE_ENTITY: 422,
    IDEMPOTENCY_KEY_REUSED: 422,
    REQUEST_TIMEOUT: 408,
    RATE_LIMITED: 429,
    INTERNAL_ERROR: 500,
    DATABASE_ERROR: 500,
    SERVICE_UNAVAILABLE: 503,
};

/**
 * Status for a code, falling back to 500.
 *
 * The fallback only matters for a value that is not in the union (for example a
 * row read from an old database record), where failing closed with a 500 is the
 * only safe answer.
 */
export const statusForCode = (code: string): number =>
    error_status[code as ErrorCode] ?? error_status.INTERNAL_ERROR;
