import { z } from "zod";
import { BadRequestError } from "@shared/errors/app.error.js";

/**
 * Shared list conventions (N-DATA-01b, approved by the owner 2026-12-13).
 *
 * Two strategies, chosen per endpoint — never one forced everywhere:
 *  - **offset** for admin tables that need page numbers and exact totals;
 *  - **cursor** for append-heavy collections (messages, notifications, audit).
 *
 * Both keep the existing envelope: `meta` carries the pagination fields and
 * nothing else changes. Ordering is always explicit and always ends with the
 * `_id` tie-breaker, so a page can never repeat or skip a row.
 */
export const pagination_default_limit = 20;
export const pagination_max_limit = 100;

const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(pagination_max_limit)
    .default(pagination_default_limit);

/** Offset paging. `page` is 1-based; `limit` is capped at 100. */
export const offset_pagination_schema = z
    .object({
        page: z.coerce.number().int().min(1).default(1),
        limit,
    })
    .strict();

/** Cursor paging. The cursor is opaque and validated by {@link decodeCursor}. */
export const cursor_pagination_schema = z
    .object({
        limit,
        cursor: z.string().trim().min(1).max(512).optional(),
    })
    .strict();

export type OffsetPaginationQuery = z.infer<typeof offset_pagination_schema>;
export type CursorPaginationQuery = z.infer<typeof cursor_pagination_schema>;

/**
 * Response metadata. `total`/`totalPages` are offset-only, `cursor` is
 * cursor-only; both stay optional so one interface serves both strategies.
 */
export const paginationMetaSchema = z.object({
    page: z.number().int().optional(),
    limit: z.number().int().optional(),
    total: z.number().int().optional(),
    totalPages: z.number().int().optional(),
    hasNext: z.boolean().optional(),
    cursor: z.string().nullable().optional(),
});

export type PaginationMeta = z.infer<typeof paginationMetaSchema>;

/** Skip/limit for a Mongo query. */
export const resolveOffset = (
    query: OffsetPaginationQuery,
): { readonly page: number; readonly limit: number; readonly skip: number } => ({
    page: query.page,
    limit: query.limit,
    skip: (query.page - 1) * query.limit,
});

/** Metadata for an offset page; `total` is the count of all matching rows. */
export const offsetMeta = (query: OffsetPaginationQuery, total: number): PaginationMeta => {
    const totalPages = Math.ceil(total / query.limit);
    return {
        page: query.page,
        limit: query.limit,
        total,
        totalPages,
        hasNext: query.page < totalPages,
    };
};

/** Metadata for a cursor page. A null cursor means "no further pages". */
export const cursorMeta = (query: CursorPaginationQuery, page: CursorPage): PaginationMeta => ({
    limit: query.limit,
    hasNext: page.hasNext,
    cursor: page.hasNext ? page.cursor : null,
});

export const sort_directions = ["asc", "desc"] as const;
export type SortDirection = (typeof sort_directions)[number];

/** Allowed sort orders for one endpoint. An unlisted value fails validation. */
export const sortSchema = <T extends readonly [string, ...string[]]>(allowed: T) => z.enum(allowed);

/**
 * Deterministic Mongo sort: the declared field first, `_id` as the tie-breaker
 * so rows that share a timestamp still have one stable order.
 */
export const sortWithTiebreaker = (
    field: string,
    direction: SortDirection,
): Record<string, 1 | -1> => ({
    [field]: direction === "asc" ? 1 : -1,
    _id: direction === "asc" ? 1 : -1,
});

export type CursorValue = string | number;

/** A page of cursor results: the rows plus what the `meta` needs. */
export interface CursorPage {
    readonly items: readonly unknown[];
    readonly hasNext: boolean;
    readonly cursor: string | null;
}

const cursor_max_length = 512;

const invalidCursor = (): BadRequestError => new BadRequestError("Invalid cursor");

/** Opaque cursor: base64url JSON of the declared keys, in insertion order. */
export const encodeCursor = (values: Readonly<Record<string, CursorValue>>): string =>
    Buffer.from(JSON.stringify(values)).toString("base64url");

/**
 * Decodes a cursor and requires exactly the declared keys, each a string or a
 * number. Anything else is a 400: a cursor is machine-generated, so a malformed
 * one is a client bug, not a state to guess at.
 *
 * The error code stays `BAD_REQUEST`, matching the audit endpoint that shipped
 * before this helper existed.
 */
export const decodeCursor = <K extends string>(
    raw: string,
    keys: readonly K[],
): Record<K, CursorValue> => {
    if (raw.length > cursor_max_length) throw invalidCursor();

    let parsed: unknown;
    try {
        parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    } catch {
        throw invalidCursor();
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw invalidCursor();
    }

    const record = parsed as Record<string, unknown>;
    if (Object.keys(record).length !== keys.length) throw invalidCursor();

    const decoded = {} as Record<K, CursorValue>;
    for (const key of keys) {
        const value = record[key];
        if (typeof value !== "string" && typeof value !== "number") throw invalidCursor();
        decoded[key] = value;
    }
    return decoded;
};

/**
 * Filter that resumes after the last row of the previous page.
 *
 * `desc` walks backwards (`$lt`), which is the common "newest first" list; the
 * operator must match the sort direction or rows would repeat.
 */
export const seekCondition = (params: {
    readonly field: string;
    readonly direction: SortDirection;
    readonly value: unknown;
    readonly id: unknown;
}): Record<string, unknown> => {
    const operator = params.direction === "desc" ? "$lt" : "$gt";
    return {
        $or: [
            { [params.field]: { [operator]: params.value } },
            { [params.field]: params.value, _id: { [operator]: params.id } },
        ],
    };
};

/**
 * Endpoint query schema: the pagination base plus the endpoint's own filters.
 *
 * Strict, so an unknown query parameter is rejected with `VALIDATION_FAILED`
 * instead of being silently ignored.
 */
export const offsetQuerySchema = <T extends z.ZodRawShape>(
    filters: T = {} as T,
): z.ZodObject<z.ZodRawShape> => offset_pagination_schema.extend(filters).strict();

/** Cursor equivalent of {@link offsetQuerySchema}. */
export const cursorQuerySchema = <T extends z.ZodRawShape>(
    filters: T = {} as T,
): z.ZodObject<z.ZodRawShape> => cursor_pagination_schema.extend(filters).strict();
