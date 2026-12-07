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

/** Cursor/offset pagination metadata, attached to list endpoints. */
export interface PaginationMeta {
    readonly page?: number;
    readonly limit?: number;
    readonly total?: number;
    readonly totalPages?: number;
    readonly hasNext?: boolean;
    readonly cursor?: string | null;
}

/** Options accepted by {@link ApiResponse.success}. */
export interface SuccessOptions {
    readonly statusCode?: number;
    readonly message?: string;
    readonly meta?: PaginationMeta;
    readonly requestId?: string;
}
