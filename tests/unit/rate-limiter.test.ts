import express, { type Express } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { ErrorMiddleware } from "@middleware/error.middleware.js";
import { createRateLimiter, isHealthRequest } from "@shared/rate-limit/rate-limiter.js";

const buildApp = (limiter: ReturnType<typeof createRateLimiter>): Express => {
    const app = express();
    app.use(limiter);
    app.get("/ping", (_req, res) => res.json({ ok: true }));
    app.get("/health/live", (_req, res) => res.json({ ok: true }));
    app.use(ErrorMiddleware.handle());
    return app;
};

describe("createRateLimiter", () => {
    it("allows requests up to the limit and then returns 429 with the error envelope", async () => {
        const app = buildApp(createRateLimiter({ name: "t1", windowMs: 60_000, limit: 2 }));

        expect((await request(app).get("/ping")).status).toBe(200);
        expect((await request(app).get("/ping")).status).toBe(200);

        const blocked = await request(app).get("/ping");
        expect(blocked.status).toBe(429);
        expect(blocked.body).toMatchObject({
            success: false,
            error: { code: "RATE_LIMITED" },
        });
    });

    it("keeps separate counters per limiter instance", async () => {
        const a = buildApp(createRateLimiter({ name: "a", windowMs: 60_000, limit: 1 }));
        const b = buildApp(createRateLimiter({ name: "b", windowMs: 60_000, limit: 1 }));

        await request(a).get("/ping");
        expect((await request(a).get("/ping")).status).toBe(429);
        expect((await request(b).get("/ping")).status).toBe(200);
    });

    it("counts per custom key", async () => {
        const app = buildApp(
            createRateLimiter({
                name: "keyed",
                windowMs: 60_000,
                limit: 1,
                keyGenerator: (req) => req.header("x-user") ?? "anon",
            }),
        );

        expect((await request(app).get("/ping").set("x-user", "u1")).status).toBe(200);
        expect((await request(app).get("/ping").set("x-user", "u1")).status).toBe(429);
        expect((await request(app).get("/ping").set("x-user", "u2")).status).toBe(200);
    });

    it("never throttles health routes when skipped", async () => {
        const app = buildApp(
            createRateLimiter({ name: "h", windowMs: 60_000, limit: 1, skip: isHealthRequest }),
        );

        for (let i = 0; i < 5; i += 1) {
            expect((await request(app).get("/health/live")).status).toBe(200);
        }
    });
});
