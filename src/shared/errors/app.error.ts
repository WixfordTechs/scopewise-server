import { ErrorCode as ErrorCodeValues, statusForCode } from "@shared/errors/error.codes.js";
import type { ErrorCode as ErrorCodeType } from "@shared/errors/error.codes.js";

// The registry (codes + code → status) lives in `error.codes.ts`, which imports
// nothing, so this module can use it without an import cycle. Re-exported here
// so existing `@shared/errors/app.error.js` imports keep working unchanged.
export const ErrorCode = ErrorCodeValues;
export type ErrorCode = ErrorCodeType;
export { statusForCode };
export { error_status } from "@shared/errors/error.codes.js";

/** A single field-level validation failure. */
export interface FieldError {
    readonly field: string;
    readonly message: string;
}

/** Shape returned to clients for every failed request. */
export interface ErrorEnvelope {
    readonly success: false;
    readonly error: {
        readonly code: ErrorCode;
        readonly message: string;
        readonly requestId?: string;
        readonly errors?: readonly FieldError[];
        readonly details?: unknown;
    };
}

/** Constructor options shared by all application errors. */
export interface AppErrorOptions {
    readonly code?: ErrorCode;
    readonly httpStatus?: number;
    /** Whether the message is safe to show to end users. */
    readonly expose?: boolean;
    readonly errors?: readonly FieldError[];
    readonly details?: unknown;
    readonly cause?: unknown;
}

/**
 * Base class for every *expected* application error.
 *
 * Anything that is not an `AppError` is treated as a bug: logged in full and
 * reported to the client as a generic 500 without leaking internals.
 */
export class AppError extends Error {
    public readonly code: ErrorCode;
    public readonly httpStatus: number;
    public readonly expose: boolean;
    public readonly errors?: readonly FieldError[];
    public readonly details?: unknown;

    constructor(message: string, options: AppErrorOptions = {}) {
        super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
        this.name = new.target.name;
        this.code = options.code ?? ErrorCode.INTERNAL_ERROR;
        // An explicit status still wins; otherwise the registry decides, so a
        // code can never drift from its documented status.
        this.httpStatus = options.httpStatus ?? statusForCode(this.code);
        this.expose = options.expose ?? this.httpStatus < 500;
        this.errors = options.errors;
        this.details = options.details;
        Error.captureStackTrace(this, new.target);
    }

    /** True when the error is safe to surface verbatim to a client. */
    public isExposed(): boolean {
        return this.expose && this.httpStatus < 500;
    }
}

/** 409 — optimistic-concurrency clash: the record changed since it was read. */
export class VersionConflictError extends AppError {
    constructor(message = "Version conflict", options: AppErrorOptions = {}) {
        super(message, {
            ...options,
            code: options.code ?? ErrorCode.VERSION_CONFLICT,
            httpStatus: 409,
        });
    }
}

/** 412 — a required precondition (state, ownership, approval) is not met. */
export class PreconditionFailedError extends AppError {
    constructor(message = "Precondition failed", options: AppErrorOptions = {}) {
        super(message, {
            ...options,
            code: options.code ?? ErrorCode.PRECONDITION_FAILED,
            httpStatus: 412,
        });
    }
}

/** 400 — malformed or semantically invalid request. */
export class BadRequestError extends AppError {
    constructor(message = "Bad request", options: AppErrorOptions = {}) {
        super(message, {
            ...options,
            code: options.code ?? ErrorCode.BAD_REQUEST,
            httpStatus: 400,
        });
    }
}

/** 401 — no or invalid credentials. */
export class UnauthorizedError extends AppError {
    constructor(message = "Unauthorized", options: AppErrorOptions = {}) {
        super(message, {
            ...options,
            code: options.code ?? ErrorCode.UNAUTHORIZED,
            httpStatus: 401,
        });
    }
}

/** 403 — authenticated but not allowed. */
export class ForbiddenError extends AppError {
    constructor(message = "Forbidden", options: AppErrorOptions = {}) {
        super(message, { ...options, code: options.code ?? ErrorCode.FORBIDDEN, httpStatus: 403 });
    }
}

/** 404 — resource does not exist. */
export class NotFoundError extends AppError {
    constructor(message = "Not found", options: AppErrorOptions = {}) {
        super(message, { ...options, code: options.code ?? ErrorCode.NOT_FOUND, httpStatus: 404 });
    }
}

/** 409 — state conflict (unique constraint, version clash). */
export class ConflictError extends AppError {
    constructor(message = "Conflict", options: AppErrorOptions = {}) {
        super(message, { ...options, code: options.code ?? ErrorCode.CONFLICT, httpStatus: 409 });
    }
}

/** 400 — an operation that requires an Idempotency-Key was called without a valid one. */
export class IdempotencyKeyRequiredError extends BadRequestError {
    constructor(
        message = "Idempotency-Key header is required for this operation",
        options: AppErrorOptions = {},
    ) {
        super(message, {
            ...options,
            code: options.code ?? ErrorCode.IDEMPOTENCY_KEY_REQUIRED,
            httpStatus: 400,
        });
    }
}

/** 422 — the same key was reused with a different payload. */
export class IdempotencyKeyReusedError extends AppError {
    constructor(
        message = "Idempotency-Key was already used with a different payload",
        options: AppErrorOptions = {},
    ) {
        super(message, {
            ...options,
            code: options.code ?? ErrorCode.IDEMPOTENCY_KEY_REUSED,
            httpStatus: 422,
        });
    }
}

/** 422 — request understood but fails business rules (schema-valid, domain-invalid). */
export class UnprocessableEntityError extends AppError {
    constructor(message = "Unprocessable entity", options: AppErrorOptions = {}) {
        super(message, {
            ...options,
            code: options.code ?? ErrorCode.UNPROCESSABLE_ENTITY,
            httpStatus: 422,
        });
    }
}

/** 429 — too many requests. */
export class TooManyRequestsError extends AppError {
    constructor(message = "Too many requests", options: AppErrorOptions = {}) {
        super(message, {
            ...options,
            code: options.code ?? ErrorCode.RATE_LIMITED,
            httpStatus: 429,
        });
    }
}

/** 500 — unexpected server failure. Message is never exposed. */
export class InternalServerError extends AppError {
    constructor(message = "Internal server error", options: AppErrorOptions = {}) {
        super(message, {
            ...options,
            code: options.code ?? ErrorCode.INTERNAL_ERROR,
            httpStatus: 500,
            expose: false,
        });
    }
}

/** 503 — dependency unavailable (database, upstream). */
export class ServiceUnavailableError extends AppError {
    constructor(message = "Service unavailable", options: AppErrorOptions = {}) {
        super(message, {
            ...options,
            code: options.code ?? ErrorCode.SERVICE_UNAVAILABLE,
            httpStatus: 503,
        });
    }
}

/** 400 — payload failed schema validation. Carries field-level detail. */
export class ValidationError extends BadRequestError {
    constructor(errors: readonly FieldError[], message = "Validation failed") {
        super(message, { code: ErrorCode.VALIDATION_FAILED, errors });
    }
}

/** 400 — an identifier is not a valid ObjectId. */
export class InvalidIdError extends BadRequestError {
    constructor(message = "Invalid resource id") {
        super(message, { code: ErrorCode.INVALID_ID });
    }
}
