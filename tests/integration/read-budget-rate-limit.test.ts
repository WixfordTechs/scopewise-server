import type { Express } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { env } from "@config/env.js";

/**
 * Reads and mutations are counted apart.
 *
 * One project card issues nine reads of its own (tasks, files, payments, refunds, agreement,
 * activity, changes, disputes, compare), so under one shared counter ordinary browsing reached
 * the mutation budget and the page answered 429. These cases pin the split: reads spend their own
 * budget, mutations keep the stricter one, and neither budget is unlimited.
 *
 * The budgets are passed in small numbers so the counters can be walked to the limit without
 * flooding the real ones; each case builds its own app, because the counter store lives on the
 * middleware instance.
 */
const withBudgets = async (read: number, write: number): Promise<Express> => {
    const { AppFactory } = await import("@app");
    return AppFactory.create({ rateLimits: { read, write } });
};

// An unrouted path still passes the limiter first, so the counter is exercised without a database.
const readProbe = (app: Express) => request(app).get("/api/v1/__read-probe");
const writeProbe = (app: Express) => request(app).post("/api/v1/__write-probe").send({});

describe("read budget vs mutation budget", () => {
    it("serves a burst of reads beyond the mutation budget", async () => {
        const app = await withBudgets(50, 5);

        for (let i = 0; i < 30; i += 1) {
            const res = await readProbe(app);
            expect(res.status, `read ${i + 1}`).not.toBe(429);
        }
    });

    it("still throttles mutations at their own budget", async () => {
        const app = await withBudgets(50, 5);

        for (let i = 0; i < 5; i += 1) {
            const res = await writeProbe(app);
            expect(res.status, `write ${i + 1}`).not.toBe(429);
        }

        const limited = await writeProbe(app);
        expect(limited.status).toBe(429);
        expect(limited.body).toMatchObject({ success: false, error: { code: "RATE_LIMITED" } });
    });

    it("counts the two budgets apart: spent writes do not shorten the read budget", async () => {
        const app = await withBudgets(50, 5);

        for (let i = 0; i < 5; i += 1) await writeProbe(app);
        expect((await writeProbe(app)).status).toBe(429);

        for (let i = 0; i < 50; i += 1) {
            const res = await readProbe(app);
            expect(res.status, `read ${i + 1}`).not.toBe(429);
        }
    });

    it("keeps the read budget bounded, not unlimited", async () => {
        const app = await withBudgets(20, 5);

        for (let i = 0; i < 20; i += 1) {
            const res = await readProbe(app);
            expect(res.status, `read ${i + 1}`).not.toBe(429);
        }

        const limited = await readProbe(app);
        expect(limited.status).toBe(429);
    });

    it("leaves health checks outside both budgets", async () => {
        const app = await withBudgets(2, 2);

        for (let i = 0; i < 10; i += 1) {
            expect((await request(app).get("/health/live")).status).toBe(200);
        }
    });

    it("both budgets are positive, so neither is switched off", () => {
        expect(env.RATE_LIMIT_MAX).toBeGreaterThan(0);
        expect(env.RATE_LIMIT_READ_MAX).toBeGreaterThan(0);
    });
});
