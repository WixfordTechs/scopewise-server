import { describe, expect, it } from "vitest";
import { BadRequestError, ErrorCode } from "@shared/errors/app.error.js";
import type { PaginationMeta } from "@shared/http/envelope.js";
import {
    cursorMeta,
    cursor_pagination_schema,
    cursorQuerySchema,
    decodeCursor,
    encodeCursor,
    offsetMeta,
    offset_pagination_schema,
    offsetQuerySchema,
    pagination_default_limit,
    pagination_max_limit,
    paginationMetaSchema,
    resolveOffset,
    seekCondition,
    sortSchema,
    sortWithTiebreaker,
} from "@shared/http/pagination.js";

describe("offset pagination", () => {
    it("defaults to page 1 and the default limit", () => {
        expect(offset_pagination_schema.parse({})).toEqual({
            page: 1,
            limit: pagination_default_limit,
        });
    });

    it("coerces query strings", () => {
        expect(offset_pagination_schema.parse({ page: "3", limit: "50" })).toEqual({
            page: 3,
            limit: 50,
        });
    });

    it("rejects page 0, negative, fractional and excessive values", () => {
        for (const bad of [{ page: "0" }, { page: "-1" }, { page: "1.5" }]) {
            expect(() => offset_pagination_schema.parse(bad)).toThrow();
        }
        expect(() => offset_pagination_schema.parse({ limit: "0" })).toThrow();
        expect(() => offset_pagination_schema.parse({ limit: "1.5" })).toThrow();
        expect(() => offset_pagination_schema.parse({ limit: "101" })).toThrow();
        expect(offset_pagination_schema.parse({ limit: String(pagination_max_limit) })).toEqual({
            page: 1,
            limit: pagination_max_limit,
        });
    });

    it("rejects an unknown query parameter instead of ignoring it", () => {
        expect(() => offset_pagination_schema.parse({ bogus: "1" })).toThrow();
        expect(() =>
            offsetQuerySchema({ status: sortSchema(["open", "closed"]) }).parse({
                status: "open",
                bogus: "1",
            }),
        ).toThrow();
    });

    it("accepts declared filters through the builder", () => {
        const schema = offsetQuerySchema({ status: sortSchema(["open", "closed"]) });
        expect(schema.parse({ status: "open", limit: "10" })).toEqual({
            status: "open",
            page: 1,
            limit: 10,
        });
        expect(() => schema.parse({ status: "other" })).toThrow();
    });

    it("computes skip/limit from a 1-based page", () => {
        expect(resolveOffset({ page: 1, limit: 20 })).toEqual({ page: 1, limit: 20, skip: 0 });
        expect(resolveOffset({ page: 3, limit: 25 })).toEqual({ page: 3, limit: 25, skip: 50 });
    });

    it("computes metadata without off-by-one errors", () => {
        expect(offsetMeta({ page: 1, limit: 20 }, 0)).toEqual({
            page: 1,
            limit: 20,
            total: 0,
            totalPages: 0,
            hasNext: false,
        });
        expect(offsetMeta({ page: 1, limit: 20 }, 40)).toEqual({
            page: 1,
            limit: 20,
            total: 40,
            totalPages: 2,
            hasNext: true,
        });
        expect(offsetMeta({ page: 2, limit: 20 }, 40)).toEqual({
            page: 2,
            limit: 20,
            total: 40,
            totalPages: 2,
            hasNext: false,
        });
        expect(offsetMeta({ page: 3, limit: 20 }, 41)).toEqual({
            page: 3,
            limit: 20,
            total: 41,
            totalPages: 3,
            hasNext: false,
        });
        // A page past the end is still reported honestly.
        expect(offsetMeta({ page: 9, limit: 20 }, 41).hasNext).toBe(false);
    });
});

describe("cursor pagination", () => {
    it("defaults the limit and leaves the cursor unset", () => {
        expect(cursor_pagination_schema.parse({})).toEqual({ limit: pagination_default_limit });
    });

    it("validates the limit bounds and the cursor length", () => {
        expect(() => cursor_pagination_schema.parse({ limit: "101" })).toThrow();
        expect(() => cursor_pagination_schema.parse({ cursor: "" })).toThrow();
        expect(() => cursor_pagination_schema.parse({ cursor: "a".repeat(513) })).toThrow();
        expect(cursor_pagination_schema.parse({ limit: "5", cursor: "abc" })).toEqual({
            limit: 5,
            cursor: "abc",
        });
    });

    it("round-trips a cursor and keeps the key order", () => {
        const cursor = encodeCursor({ t: 1_700_000_000_000, i: "65f000000000000000000001" });
        expect(decodeCursor(cursor, ["t", "i"])).toEqual({
            t: 1_700_000_000_000,
            i: "65f000000000000000000001",
        });
        expect(Buffer.from(cursor, "base64url").toString("utf8")).toBe(
            '{"t":1700000000000,"i":"65f000000000000000000001"}',
        );
    });

    it("rejects malformed, truncated and re-ordered cursors", () => {
        const cases: unknown[] = [
            "not-a-cursor",
            Buffer.from("[]").toString("base64url"),
            Buffer.from("null").toString("base64url"),
            Buffer.from('{"t":1}').toString("base64url"),
            Buffer.from('{"t":1,"i":"a","x":2}').toString("base64url"),
            Buffer.from('{"t":1,"i":{}}').toString("base64url"),
            "a".repeat(513),
        ];

        for (const raw of cases) {
            expect(() => decodeCursor(String(raw), ["t", "i"])).toThrow(BadRequestError);
        }
    });

    it("keeps the error code that the shipped audit endpoint returns", () => {
        try {
            decodeCursor("nope", ["t", "i"]);
        } catch (error) {
            expect((error as BadRequestError).code).toBe(ErrorCode.BAD_REQUEST);
            expect((error as BadRequestError).httpStatus).toBe(400);
        }
    });

    it("reports the cursor only while another page exists", () => {
        const withNext = cursorMeta({ limit: 5 }, { items: [], hasNext: true, cursor: "abc" });
        expect(withNext).toEqual({ limit: 5, hasNext: true, cursor: "abc" });

        const last = cursorMeta({ limit: 5 }, { items: [], hasNext: false, cursor: "abc" });
        expect(last).toEqual({ limit: 5, hasNext: false, cursor: null });
    });

    it("builds strict endpoint schemas with filters", () => {
        const schema = cursorQuerySchema({ kind: sortSchema(["text", "system"]) });
        expect(schema.parse({ kind: "text", limit: "10" })).toEqual({
            kind: "text",
            limit: 10,
        });
        expect(() => schema.parse({ bogus: "1" })).toThrow();
    });
});

describe("deterministic ordering", () => {
    it("adds the _id tie-breaker in the same direction", () => {
        expect(sortWithTiebreaker("createdAt", "desc")).toEqual({ createdAt: -1, _id: -1 });
        expect(sortWithTiebreaker("createdAt", "asc")).toEqual({ createdAt: 1, _id: 1 });
    });

    it("walks backwards with $lt and forwards with $gt", () => {
        const id = "65f000000000000000000001";
        expect(
            seekCondition({ field: "createdAt", direction: "desc", value: new Date(0), id }),
        ).toEqual({
            $or: [
                { createdAt: { $lt: new Date(0) } },
                { createdAt: new Date(0), _id: { $lt: id } },
            ],
        });
        expect(seekCondition({ field: "name", direction: "asc", value: "m", id })).toEqual({
            $or: [{ name: { $gt: "m" } }, { name: "m", _id: { $gt: id } }],
        });
    });

    it("rejects a sort value that is not declared for the endpoint", () => {
        const schema = sortSchema(["createdAt", "name"]);
        expect(schema.parse("name")).toBe("name");
        expect(() => schema.parse("hacked")).toThrow();
    });
});

describe("metadata type", () => {
    it("matches the PaginationMeta interface field for field", () => {
        // Compile-time exhaustiveness: a field added on one side only fails to build.
        const fields: Record<keyof PaginationMeta, true> = {
            page: true,
            limit: true,
            total: true,
            totalPages: true,
            hasNext: true,
            cursor: true,
        };
        expect(Object.keys(paginationMetaSchema.shape).sort()).toEqual(Object.keys(fields).sort());

        const sample: PaginationMeta = offsetMeta({ page: 1, limit: 20 }, 1);
        expect(sample.limit).toBe(20);
    });
});
