import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import type { Express } from "express";

let app: Express;

beforeAll(async () => {
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

describe("metrics endpoint", () => {
    it("exposes Prometheus text format", async () => {
        const res = await request(app).get("/metrics");

        expect(res.status).toBe(200);
        expect(res.headers["content-type"]).toContain("text/plain");
        expect(res.text).toContain("# HELP");
    });

    it("records request counters after traffic", async () => {
        await request(app).get("/health/live");
        const res = await request(app).get("/metrics");

        expect(res.text).toContain("http_requests_total");
        expect(res.text).toContain("http_request_duration_seconds");
    });

    it("exposes default Node process metrics", async () => {
        const res = await request(app).get("/metrics");

        expect(res.text).toContain("process_uptime_seconds");
    });
});

describe("OpenAPI document", () => {
    it("serves a valid OpenAPI 3.1 spec as JSON", async () => {
        const res = await request(app).get("/docs/openapi.json");

        expect(res.status).toBe(200);
        expect(res.body.openapi).toBe("3.1.0");
        expect(res.body.info.title).toBeTruthy();
    });

    it("documents the health paths", async () => {
        const res = await request(app).get("/docs/openapi.json");

        expect(Object.keys(res.body.paths)).toEqual(
            expect.arrayContaining(["/health/live", "/health/ready"]),
        );
    });

    it("includes the shared error envelope component", async () => {
        const res = await request(app).get("/docs/openapi.json");

        expect(res.body.components.schemas.ErrorEnvelope).toBeDefined();
    });

    it("serves the Swagger UI", async () => {
        const res = await request(app).get("/docs/");
        expect(res.status).toBe(200);
        expect(res.text).toContain("swagger");
    });
});
