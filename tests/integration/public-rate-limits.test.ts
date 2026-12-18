import type { Express } from "express";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * R8-04: every unauthenticated customer entry point carries its own per-address limiter.
 * The global limiter is disabled for the test app, so a 429 here proves the route-level
 * limiter exists and fires. Each case uses its own forwarded IP so counters cannot leak
 * between cases.
 */
let app: Express;

const secret = "test-user-bff-secret-0123456789-abcdefgh";
let ip = 0;

const nextIp = (): string => `10.88.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`;

const post = (path: string, clientIp: string, body: unknown = {}) =>
    request(app)
        .post(`/api/v1/auth${path}`)
        .set("x-user-bff-key", secret)
        .set("x-user-client-ip", clientIp)
        .set("x-user-user-agent", "rate-limit-test")
        .send(body as object);

beforeAll(async () => {
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

describe("public customer route rate limits (R8-04)", () => {
    const cases: readonly { path: string; limit: number; body?: unknown }[] = [
        { path: "/signup", limit: 10 },
        { path: "/leads/quick-estimate", limit: 10 },
        { path: "/leads/consultation-request", limit: 10 },
        { path: "/verify-email", limit: 10 },
        { path: "/verify-email/resend", limit: 5 },
        { path: "/login", limit: 5 },
        { path: "/google", limit: 10 },
        { path: "/password/forgot", limit: 5 },
        { path: "/password/reset", limit: 10 },
    ];

    it.each(cases)("throttles POST $path after $limit attempts", async ({ path, limit }) => {
        const clientIp = nextIp();
        for (let attempt = 0; attempt < limit; attempt += 1) {
            // Malformed bodies fail validation with 400 before any database call; the limiter runs first.
            const res = await post(path, clientIp, { email: { $gt: "" } });
            expect(res.status, `attempt ${attempt + 1}`).toBe(400);
        }
        const limited = await post(path, clientIp, { email: { $gt: "" } });
        expect(limited.status).toBe(429);
        expect(limited.body).toMatchObject({ success: false, error: { code: "RATE_LIMITED" } });
    });
});
