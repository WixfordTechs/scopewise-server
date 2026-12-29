import type { Express } from "express";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * R8-04 input hardening checks: public customer bodies are strict JSON shapes, so MongoDB
 * operators, extra keys and prototype keys are rejected with the standard 400 envelope
 * instead of reaching a query, and malformed JSON is a client error.
 */
let app: Express;

const secret = "test-user-bff-secret-0123456789-abcdefgh";
let ip = 0;

const postRaw = (path: string, raw: string, contentType = "application/json") =>
    request(app)
        .post(`/api/v1/auth${path}`)
        .set("x-user-bff-key", secret)
        .set("x-user-client-ip", `10.89.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`)
        .set("x-user-user-agent", "hardening-test")
        .set("Content-Type", contentType)
        .send(raw);

const post = (path: string, body: unknown) => postRaw(path, JSON.stringify(body));

beforeAll(async () => {
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

describe("input hardening on public customer routes (R8-04)", () => {
    const cases: readonly { path: string; body: unknown }[] = [
        {
            path: "/signup",
            body: { name: "R", email: { $gt: "" }, password: "long-enough-pass-123456" },
        },
        {
            path: "/leads/quick-estimate",
            body: { name: { $ne: null }, email: "a@b.co", consentVersion: 1 },
        },
        { path: "/leads/consultation-request", body: { email: { $gt: "" } } },
        { path: "/login", body: { email: { $gt: "" }, password: "x" } },
        { path: "/password/forgot", body: { email: { $regex: ".*" } } },
        {
            path: "/password/reset",
            body: { token: { $ne: null }, password: "long-enough-pass-123456" },
        },
    ];

    it.each(cases)("rejects MongoDB operator objects at POST $path", async ({ path, body }) => {
        const res = await post(path, body);
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ success: false, error: { code: "VALIDATION_FAILED" } });
    });

    it("rejects unknown keys instead of silently accepting them", async () => {
        const res = await post("/leads/consultation-request", {
            email: "lead@example.com",
            $where: "this.email != null",
        });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe("VALIDATION_FAILED");
    });

    it("answers malformed JSON with a client error, never a 500", async () => {
        const res = await postRaw("/leads/consultation-request", '{"email":');
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ success: false });
        expect(JSON.stringify(res.body)).not.toMatch(/SyntaxError|at JSON\.parse/);
    });

    it("never turns urlencoded brackets into nested MongoDB operators", async () => {
        const nested = await postRaw(
            "/leads/consultation-request",
            "email%5B%24gt%5D=lead%40example.com",
            "application/x-www-form-urlencoded",
        );
        expect(nested.status).toBe(400);
        expect(nested.body).toMatchObject({ success: false });

        const extra = await postRaw(
            "/leads/consultation-request",
            "email=lead%40example.com&%24where=this.email",
            "application/x-www-form-urlencoded",
        );
        expect(extra.status).toBe(400);
        expect(extra.body).toMatchObject({ success: false });
    });
});
