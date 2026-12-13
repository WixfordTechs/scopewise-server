import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { ErrorMiddleware } from "@middleware/error.middleware.js";
import { ApiResponse } from "@shared/http/api-response.js";
import {
    cursorMeta,
    cursorQuerySchema,
    offsetMeta,
    offsetQuerySchema,
    resolveOffset,
    sortSchema,
} from "@shared/http/pagination.js";

/**
 * Exercises the helpers over real HTTP: validation failures go through the
 * shared error middleware, and successes keep the existing envelope.
 *
 * The router is defined in the test on purpose — this task adds helpers only,
 * no product list endpoint.
 */
const rows = Array.from({ length: 7 }, (_, index) => ({
    id: String(index + 1),
    name: `row-${index + 1}`,
}));

const offsetSchema = offsetQuerySchema({ sort: sortSchema(["id", "name"]) });
const cursorSchema = cursorQuerySchema({ sort: sortSchema(["id", "name"]) });

const app = express();
app.get("/offset", (req, res) => {
    const query = offsetSchema.parse(req.query) as unknown as {
        page: number;
        limit: number;
        sort: "id" | "name";
    };
    const pageQuery = { page: query.page, limit: query.limit };
    const start = offsetMeta(pageQuery, rows.length);
    const { skip } = resolveOffset(pageQuery);
    ApiResponse.paginated(res, rows.slice(skip, skip + query.limit), start);
});
app.get("/cursor", (req, res) => {
    const query = cursorSchema.parse(req.query) as unknown as {
        limit: number;
        cursor?: string;
    };
    // The cursor is only validated through meta here; the helpers are unit-tested.
    const page = cursorMeta(query, { items: rows, hasNext: true, cursor: "next-page" });
    ApiResponse.paginated(res, rows.slice(0, query.limit), page);
});
app.use(ErrorMiddleware.handle());

describe("list contract over HTTP", () => {
    it("serves an offset page with the documented meta", async () => {
        const res = await request(app).get("/offset?page=2&limit=3&sort=id");

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            success: true,
            statusCode: 200,
            message: "Success",
            meta: { page: 2, limit: 3, total: 7, totalPages: 3, hasNext: true },
        });
        expect(res.body.data.map((row: { id: string }) => row.id)).toEqual(["4", "5", "6"]);
        expect(res.body.meta.cursor).toBeUndefined();
    });

    it("stops at the last offset page", async () => {
        const res = await request(app).get("/offset?page=3&limit=3&sort=id");

        expect(res.body.meta).toMatchObject({ hasNext: false, page: 3 });
        expect(res.body.data).toHaveLength(1);
    });

    it("serves a cursor page and reports the next cursor", async () => {
        const res = await request(app).get("/cursor?limit=2&sort=id");

        expect(res.status).toBe(200);
        expect(res.body.meta).toEqual({ limit: 2, hasNext: true, cursor: "next-page" });
        expect(res.body.meta.total).toBeUndefined();
    });

    it("rejects an excessive limit, a bad page and unknown parameters", async () => {
        const cases = ["/offset?limit=1000", "/offset?page=0", "/offset?nope=1", "/cursor?limit=0"];

        for (const url of cases) {
            const res = await request(app).get(url);
            expect(res.status, url).toBe(400);
            expect(res.body.error.code).toBe("VALIDATION_FAILED");
            expect(res.body.error.errors?.length).toBeGreaterThan(0);
        }
    });

    it("caps the limit at the approved maximum", async () => {
        const res = await request(app).get("/offset?limit=100&sort=id");
        expect(res.status).toBe(200);
        expect(res.body.meta.limit).toBe(100);
        expect(res.body.meta.totalPages).toBe(1);
    });
});
