import type { PaginationMeta } from "@shared/http/pagination.js";

/**
 * Every successful response has this exact shape, so clients can parse one
 * thing. Field-level errors use {@link FieldError} from the error module.
 */
export interface SuccessEnvelope<T> {
    readonly success: true;
    readonly statusCode: number;
    readonly message: string;
    readonly data: T;
    readonly meta?: PaginationMeta;
    readonly requestId?: string;
}

/**
 * Cursor/offset pagination metadata, attached to list endpoints.
 *
 * Defined once as a Zod schema in `pagination.ts` so the OpenAPI component
 * cannot drift from the TypeScript type; re-exported here for existing imports.
 */
export type { PaginationMeta } from "@shared/http/pagination.js";

/** Options accepted by {@link ApiResponse.success}. */
export interface SuccessOptions {
    readonly statusCode?: number;
    readonly message?: string;
    readonly meta?: PaginationMeta;
    readonly requestId?: string;
}
