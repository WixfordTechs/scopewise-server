import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import type { Express } from "express";

/**
 * HTTP-level tests.
 *
 * The app is built once with rate limiting disabled: these tests assert
 * routing/envelope behaviour, not throttle behaviour.
 */
let app: Express;

beforeAll(async () => {
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

describe("health endpoints", () => {
    it("GET /health/live returns 200 without touching the database", async () => {
        const res = await request(app).get("/health/live");

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            success: true,
            statusCode: 200,
            data: { status: "ok" },
        });
        expect(typeof res.body.data.uptimeSeconds).toBe("number");
    });

    it("GET /health/ready reports the database as down and returns 503", async () => {
        // No database connection is established in this suite.
        const res = await request(app).get("/health/ready");

        expect(res.status).toBe(503);
        expect(res.body).toMatchObject({
            success: false,
            data: { status: "degraded", database: "down" },
        });
    });

    it("GET /health is an alias for readiness", async () => {
        const res = await request(app).get("/health");
        expect([200, 503]).toContain(res.status);
        expect(res.body).toHaveProperty("data.database");
    });
});

describe("unknown routes", () => {
    it("returns a 404 in the standard error envelope", async () => {
        const res = await request(app).get("/does-not-exist");

        expect(res.status).toBe(404);
        expect(res.body).toMatchObject({
            success: false,
            error: { code: "ROUTE_NOT_FOUND" },
        });
        expect(res.body.error.message).toContain("/does-not-exist");
    });

    it("does not leak the Express fingerprint", async () => {
        const res = await request(app).get("/does-not-exist");
        expect(res.headers["x-powered-by"]).toBeUndefined();
    });
});

describe("request correlation", () => {
    it("echoes a well-formed inbound request id", async () => {
        const id = "test-trace-id-12345678";
        const res = await request(app).get("/health/live").set("X-Request-Id", id);

        expect(res.headers["x-request-id"]).toBe(id);
    });

    it("generates an id when the inbound header is malformed", async () => {
        const res = await request(app)
            .get("/health/live")
            .set("X-Request-Id", "has spaces and is not valid");

        expect(res.headers["x-request-id"]).toBeDefined();
        expect(res.headers["x-request-id"]).not.toBe("has spaces and is not valid");
    });

    it("includes the request id in error envelopes", async () => {
        const res = await request(app).get("/nope");
        expect(res.body.error.requestId).toBe(res.headers["x-request-id"]);
    });
});

describe("body parsing errors", () => {
    it("returns a 400 envelope for malformed JSON", async () => {
        const res = await request(app)
            .post("/api/v1/anything")
            .set("Content-Type", "application/json")
            .send('{"broken":');

        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({
            success: false,
            error: { code: "BAD_REQUEST" },
        });
    });
});

describe("security headers", () => {
    it("sets the core helmet headers, HSTS and a no-referrer policy", async () => {
        const res = await request(app).get("/health/live");

        expect(res.headers["x-content-type-options"]).toBe("nosniff");
        expect(res.headers["x-frame-options"]).toBeDefined();
        expect(res.headers["strict-transport-security"]).toBeDefined();
        expect(res.headers["referrer-policy"]).toBe("no-referrer");
    });

    it("does not reflect arbitrary origins when CORS is unconfigured", async () => {
        const res = await request(app).get("/health/live").set("Origin", "https://evil.example");

        expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    });
});
