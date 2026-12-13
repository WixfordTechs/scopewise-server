import express, { type Express, type Request, type Response } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ErrorMiddleware } from "@middleware/error.middleware.js";
import { idempotency } from "@middleware/idempotency.middleware.js";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import { fingerprintPayload, idempotencyService } from "@shared/idempotency/idempotency.service.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import type { StaffPermission } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { connectIsolatedDb } from "./helpers.js";

let cleanup: () => Promise<void>;
let app: Express;
let handlerCalls = 0;

const staff = (id: string, permissions: readonly StaffPermission[]): AuthenticatedStaff =>
    ({
        id,
        email: `${id}@test.dev`,
        name: id,
        role: "admin",
        permissions,
        sessionId: "s-test",
        sessionIdleMinutes: 30,
        twoFactorEnabled: false,
        sessionExpiresAt: new Date(),
        idleExpiresAt: new Date(),
    }) as AuthenticatedStaff;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("idempotency-http");
    await IdempotencyModel.init();

    app = express();
    app.use(express.json());
    // Test-only auth stub: header x-test-actor chooses staff identity/role.
    app.use((req: Request, _res: Response, next) => {
        const actor = req.header("x-test-actor");
        if (actor) {
            const [id, perms] = actor.split(":");
            req.staff = staff(id ?? "a1", (perms ?? "staff").split(",") as StaffPermission[]);
        }
        next();
    });
    app.post(
        "/widgets",
        // Authorization BEFORE idempotency: replay must re-run the guard.
        (req: Request, res: Response, next) => {
            if (!req.staff) return next();
            if (!req.staff.permissions.includes("staff")) {
                res.status(403).json({
                    success: false,
                    error: { code: "FORBIDDEN", message: "nope" },
                });
                return;
            }
            next();
        },
        idempotency("widget.create"),
        (req: Request, res: Response) => {
            handlerCalls += 1;
            res.status(201).json({
                success: true,
                data: { id: `w-${handlerCalls}`, echo: req.body },
            });
        },
    );
    app.use(ErrorMiddleware.handle());
});

afterAll(async () => {
    await cleanup();
});

const post = (key?: string, actor = "a1:staff", body: unknown = { name: "x" }) => {
    const req = request(app)
        .post("/widgets")
        .send(body as object);
    if (key !== undefined) req.set("Idempotency-Key", key);
    if (actor) req.set("x-test-actor", actor);
    return req;
};

describe("idempotency middleware over HTTP (M2-T05 infra)", () => {
    it("requires a valid key and an authenticated actor", async () => {
        handlerCalls = 0;
        const missing = await post(undefined);
        expect(missing.status).toBe(400);
        expect(missing.body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");

        const unauthenticated = await post("k1", "");
        expect(unauthenticated.status).toBe(401);
        expect(handlerCalls).toBe(0);
    });

    it("executes once and replays the stored response for same key + same payload", async () => {
        handlerCalls = 0;
        const first = await post("replay-1");
        expect(first.status).toBe(201);
        expect(first.headers["idempotent-replayed"]).toBeUndefined();

        const second = await post("replay-1");
        expect(second.status).toBe(201);
        expect(second.headers["idempotent-replayed"]).toBe("true");
        expect(second.body).toEqual(first.body);
        expect(handlerCalls).toBe(1);
    });

    it("rejects same key + different payload with 422", async () => {
        await post("mismatch-1", "a1:staff", { name: "a" });
        const bad = await post("mismatch-1", "a1:staff", { name: "b" });
        expect(bad.status).toBe(422);
        expect(bad.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    });

    it("runs concurrent duplicates exactly once (others 409 or replay)", async () => {
        handlerCalls = 0;
        const results = await Promise.all([
            post("conc-1"),
            post("conc-1"),
            post("conc-1"),
            post("conc-1"),
        ]);
        expect(handlerCalls).toBe(1);
        for (const res of results) {
            expect([201, 409]).toContain(res.status);
        }
        expect(results.filter((r) => r.status === 201).length).toBeGreaterThanOrEqual(1);
    });

    it("scopes by actor: another actor with the same key executes independently", async () => {
        handlerCalls = 0;
        await post("shared-1", "actor-a:staff");
        await post("shared-1", "actor-b:staff");
        expect(handlerCalls).toBe(2);
    });

    it("rechecks authorization before replay (role revoked → 403, no replay)", async () => {
        await post("role-1", "role-actor:staff");
        const revoked = await post("role-1", "role-actor:review");
        expect(revoked.status).toBe(403);
        expect(revoked.headers["idempotent-replayed"]).toBeUndefined();
    });

    it("reuses an expired record for a fresh execution", async () => {
        handlerCalls = 0;
        await post("expired-1", "a1:staff", { name: "old" });
        await IdempotencyModel.updateOne(
            { key: "expired-1" },
            { $set: { expiresAt: new Date(Date.now() - 1_000) } },
        );
        const again = await post("expired-1", "a1:staff", { name: "old" });
        expect(again.status).toBe(201);
        expect(again.headers["idempotent-replayed"]).toBeUndefined();
        expect(handlerCalls).toBeGreaterThanOrEqual(1);
    });

    it("never replays Set-Cookie or credential headers", async () => {
        const first = await post("cookie-1", "cookie-actor:staff");
        expect(first.headers["set-cookie"]).toBeUndefined();
        const second = await post("cookie-1", "cookie-actor:staff");
        expect(second.headers["set-cookie"]).toBeUndefined();
    });

    it("fingerprint is order-insensitive for body keys", async () => {
        expect(fingerprintPayload({ method: "POST", params: {}, body: { b: 1, a: 2 } })).toBe(
            fingerprintPayload({ method: "POST", params: {}, body: { a: 2, b: 1 } }),
        );
        expect(
            await idempotencyService.find({
                actorType: "staff",
                actorId: "a1",
                operationId: "widget.create",
                apiVersion: "v1",
                key: "replay-1",
            }),
        ).not.toBeNull();
    });
});
