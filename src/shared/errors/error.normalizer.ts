import { ZodError } from "zod";
import {
    AppError,
    BadRequestError,
    ConflictError,
    ErrorCode,
    type FieldError,
    InternalServerError,
    NotFoundError,
    ServiceUnavailableError,
    UnauthorizedError,
} from "@shared/errors/app.error.js";

/** The canonical, transport-ready representation of any thrown value. */
export interface NormalizedError {
    readonly statusCode: number;
    readonly code: ErrorCode;
    readonly message: string;
    readonly errors?: readonly FieldError[];
    readonly details?: unknown;
    /** Full detail for logs. Never sent to the client. */
    readonly cause: unknown;
    /** True when this represents a bug rather than an expected condition. */
    readonly isUnexpected: boolean;
}

interface ErrorShape {
    readonly name?: string;
    readonly message?: string;
    readonly status?: unknown;
    readonly statusCode?: unknown;
    readonly code?: unknown;
    readonly type?: unknown;
    readonly path?: unknown;
    readonly errors?: unknown;
    readonly keyValue?: unknown;
    readonly issues?: unknown;
}

/** Converts a Zod path array into dot/bracket notation: `items.0.name`. */
const formatPath = (path: readonly PropertyKey[]): string =>
    path
        .map((segment) => (typeof segment === "number" ? `[${segment}]` : String(segment)))
        .join(".")
        .replace(/\.\[/g, "[");

/**
 * Maps every error source this service can encounter into one
 * {@link NormalizedError}. Centralising this is what keeps the HTTP layer
 * simple and prevents provider-specific shapes leaking into responses.
 */
export class ErrorNormalizer {
    /** Normalize anything that was thrown. */
    public static normalize(input: unknown): NormalizedError {
        if (input instanceof AppError) return ErrorNormalizer.fromAppError(input);
        if (input instanceof ZodError) return ErrorNormalizer.fromZodError(input);
        if (input instanceof Error) return ErrorNormalizer.fromNativeError(input);
        return {
            statusCode: 500,
            code: ErrorCode.INTERNAL_ERROR,
            message: "Internal server error",
            cause: input,
            isUnexpected: true,
        };
    }

    private static fromAppError(error: AppError): NormalizedError {
        return {
            statusCode: error.httpStatus,
            code: error.code,
            message: error.isExposed() ? error.message : "Internal server error",
            ...(error.errors && { errors: error.errors }),
            ...(error.details !== undefined && { details: error.details }),
            cause: error,
            isUnexpected: error.httpStatus >= 500,
        };
    }

    private static fromZodError(error: ZodError): NormalizedError {
        const errors: FieldError[] = error.issues.map((issue) => ({
            field: formatPath(issue.path) || "(root)",
            message: issue.message,
        }));
        return {
            statusCode: 400,
            code: ErrorCode.VALIDATION_FAILED,
            message: "Validation failed",
            errors,
            cause: error,
            isUnexpected: false,
        };
    }

    private static fromNativeError(error: Error): NormalizedError {
        const shape = error as Error & ErrorShape;

        // mongoose ValidationError: { name: "ValidationError", errors: { field: { message, path } } }
        if (shape.name === "ValidationError" && ErrorNormalizer.isRecord(shape.errors)) {
            return ErrorNormalizer.fromMongooseValidation(shape);
        }

        // mongoose CastError: a value could not be cast to the schema type.
        if (shape.name === "CastError" && typeof shape.path === "string") {
            return {
                statusCode: 400,
                code: ErrorCode.INVALID_ID,
                message: `Invalid value for "${shape.path}"`,
                cause: error,
                isUnexpected: false,
            };
        }

        // MongoServerError: duplicate key (E11000).
        if (shape.code === 11_000) {
            const fields = ErrorNormalizer.isRecord(shape.keyValue)
                ? Object.keys(shape.keyValue)
                : [];
            const field = fields[0];
            const conflict = new ConflictError(
                field ? `A record with this ${field} already exists` : "Duplicate key",
                { code: ErrorCode.DUPLICATE_KEY },
            );
            return {
                statusCode: conflict.httpStatus,
                code: conflict.code,
                message: conflict.message,
                ...(fields.length > 0 && {
                    errors: fields.map((f) => ({ field: f, message: "Already in use" })),
                }),
                cause: error,
                isUnexpected: false,
            };
        }

        // Mongo network / topology errors -> 503 rather than 500.
        if (
            shape.name === "MongoNetworkError" ||
            shape.name === "MongoServerSelectionError" ||
            shape.name === "MongooseServerSelectionError"
        ) {
            return ErrorNormalizer.fromAppError(
                new ServiceUnavailableError("Database temporarily unavailable", {
                    code: ErrorCode.DATABASE_ERROR,
                    cause: error,
                }),
            );
        }

        // body-parser errors carry a `status`/`type` and are client mistakes.
        if (typeof shape.status === "number" && shape.status >= 400 && shape.status < 500) {
            const badRequest = new BadRequestError(
                shape.type === "entity.too.large"
                    ? "Request body too large"
                    : "Invalid request body",
                { code: ErrorCode.BAD_REQUEST, cause: error },
            );
            return ErrorNormalizer.fromAppError(badRequest);
        }

        // Express 5 / http-errors style `statusCode`.
        const declared = shape.statusCode;
        if (typeof declared === "number" && declared >= 400 && declared < 500) {
            const mapped =
                declared === 401
                    ? new UnauthorizedError(shape.message ?? undefined, { cause: error })
                    : declared === 404
                      ? new NotFoundError(shape.message ?? undefined, { cause: error })
                      : new BadRequestError(shape.message ?? undefined, { cause: error });
            return ErrorNormalizer.fromAppError(mapped);
        }

        // Anything else is a bug: hide the message, keep the cause for logs.
        return ErrorNormalizer.fromAppError(new InternalServerError(undefined, { cause: error }));
    }

    private static fromMongooseValidation(shape: ErrorShape): NormalizedError {
        const entries = Object.values(shape.errors as Record<string, unknown>);
        const errors: FieldError[] = entries.flatMap((entry) => {
            if (!ErrorNormalizer.isRecord(entry)) return [];
            const path = typeof entry.path === "string" ? entry.path : "(root)";
            const message = typeof entry.message === "string" ? entry.message : "Invalid value";
            return [{ field: path, message }];
        });

        return {
            statusCode: 400,
            code: ErrorCode.VALIDATION_FAILED,
            message: "Validation failed",
            errors,
            cause: shape,
            isUnexpected: false,
        };
    }

    private static isRecord(value: unknown): value is Record<string, unknown> {
        return typeof value === "object" && value !== null;
    }
}
