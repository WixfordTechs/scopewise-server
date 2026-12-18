/**
 * R1 — `idempotentCommand` route wrapper through the REAL application chain (AppFactory: request context,
 * helmet, cors, compression, body parsing, logging, metrics, real RequestTimeoutMiddleware, real
 * ErrorMiddleware) with the REAL staff guards (requireBff → authenticateStaff → requirePermission), real
 * sessions and real sockets. Test routes are mounted on the real `apiRouter`; no production route is touched.
 *
 * One additional case builds a small app around the REAL `RequestTimeoutMiddleware` class with a short
 * budget (the AppFactory budget is the environment's 15 s), to prove the timeout path without sleeping.
 *
 * Asserted invariants (approved I4, I7, I9): disconnect and timeout never allow a second execution;
 * replay is byte-identical with `Idempotent-Replayed`; authn → authz → validation → idempotency ordering
 * and re-authorization on retry; in-flight conflicts are a retryable 409; unknown query is rejected before any
 * claim; late writes after a timeout are ignored quietly.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Express, type Request, type Response } from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ErrorMiddleware } from "@middleware/error.middleware.js";
import { RequestTimeoutMiddleware } from "@middleware/request-timeout.middleware.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { apiRouter } from "@routes/index.js";
import { BadRequestError } from "@shared/errors/app.error.js";
import { IdempotencyExecutor } from "@shared/idempotency/idempotency.executor.js";
import { booleanFlagQuery, idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import mongoose from "mongoose";
import { connectIsolatedDb } from "./helpers.js";

const BFF_SECRET = "test-bff-secret-0123456789-abcdefghijkl";
const PASSWORD = "Admin@123456";
let cleanup: () => Promise<void>;
let server: http.Server;
let base = "";
let ipCounter = 0;

interface Latch<T = void> {
    readonly promise: Promise<T>;
    readonly resolve: (v: T) => void;
}
const latch = <T = void>(): Latch<T> => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => {
        resolve = r;
    });
    return { promise, resolve };
};
const guard = (ms: number, label: string): Promise<never> =>
    new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`HANG GUARD: ${label}`)), ms).unref();
    });

const effects = () => mongoose.connection.db!.collection("r1http_effects");
const holds = new Map<string, Latch>();
const entered = new Map<string, Latch>();
const committed = new Map<string, Latch>();
let handlerRuns = 0;

const executor = new IdempotencyExecutor({ waitBudgetMs: 250 });

const command = idempotentCommand(
    {
        operationId: "r1http.create",
        retentionClass: "standard",
        semanticQuery: { dryRun: booleanFlagQuery },
        domainGuard: "test: one effect per key (counter collection)",
    },
    async ({ req, session, key }) => {
        handlerRuns += 1;
        entered.get(key)?.resolve();
        await holds.get(key)?.promise;
        await effects().insertOne({ key }, { session });
        committed.get(key)?.resolve(); // NB: resolves at end of work; the commit follows immediately
        return {
            status: 201,
            message: "Created",
            data: { id: `op-${key}`, dryRun: req.query.dryRun === "true" },
            headers: { Location: `/things/op-${key}`, "Set-Cookie": "sid=must-never-be-stored" },
            resourceRef: { type: "thing", id: `op-${key}` },
        };
    },
    { executor },
);

/** Body validation sits BEFORE the idempotency wrapper (approved ordering). */
const validateBody = (req: Request, _res: Response, next: (e?: unknown) => void): void => {
    const body = req.body as { amount?: unknown } | undefined;
    if (typeof body?.amount !== "number" || body.amount <= 0) {
        next(new BadRequestError("amount must be a positive number"));
        return;
    }
    next();
};

interface Reply {
    readonly status: number;
    readonly headers: { get: (name: string) => string | null };
    readonly text: string;
    json: () => {
        error?: { code?: string };
        success?: boolean;
        requestId?: string;
        data?: unknown;
    };
}
const raw = (
    origin: string,
    path: string,
    headers: Record<string, string>,
    body?: string,
): Promise<Reply> =>
    new Promise((resolve, reject) => {
        const req = http.request(
            `${origin}${path}`,
            { method: "POST", headers, agent: new http.Agent({ keepAlive: false }) },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c: Buffer) => chunks.push(c));
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: {
                            get: (n) =>
                                (res.headers[n.toLowerCase()] as string | undefined) ?? null,
                        },
                        text,
                        json: () => JSON.parse(text) as ReturnType<Reply["json"]>,
                    });
                });
            },
        );
        req.on("error", reject);
        if (body !== undefined) req.write(body);
        req.end();
    });

const bff = () => ({
    "x-staff-bff-key": BFF_SECRET,
    "x-staff-client-ip": `10.7.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});
const call = (
    key: string | undefined,
    token: string,
    body: unknown = { amount: 10 },
    query = "",
    path = "/__r1/commands",
) =>
    raw(
        base,
        `${path}${query}`,
        {
            ...bff(),
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            ...(key !== undefined && { "idempotency-key": key }),
        },
        JSON.stringify(body),
    );

const seed = async (email: string, role: StaffRole) =>
    staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(PASSWORD),
    });
const signIn = async (email: string): Promise<string> => {
    const res = await raw(
        base,
        "/api/v1/staff/auth/login",
        { ...bff(), "content-type": "application/json" },
        JSON.stringify({ email, password: PASSWORD }),
    );
    expect(res.status).toBe(200);
    return (res.json() as { data: { token: string } }).data.token;
};

let adminToken = "";
let analystToken = "";
let adminId = "";

beforeAll(async () => {
    cleanup = await connectIsolatedDb("idem-command-http");
    await Promise.all([
        IdempotencyModel.init(),
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
    ]);
    apiRouter.post(
        "/__r1/commands",
        requireBff(),
        authenticateStaff(),
        requirePermission("staff"),
        validateBody,
        command,
    );
    const { AppFactory } = await import("@app");
    const app: Express = AppFactory.create({ rateLimit: false });
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const admin = await seed("r1-admin@test.dev", "admin");
    adminId = String(admin._id);
    await seed("r1-analyst@test.dev", "analyst");
    adminToken = await signIn("r1-admin@test.dev");
    analystToken = await signIn("r1-analyst@test.dev");
});

afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await cleanup();
});

const reset = async (): Promise<void> => {
    await IdempotencyModel.deleteMany({});
    await effects().deleteMany({});
    holds.clear();
    entered.clear();
    committed.clear();
    handlerRuns = 0;
};
const state = async (key: string) => ({
    effects: await effects().countDocuments({ key }),
    records: await IdempotencyModel.countDocuments({ key }),
});

describe("replay contract", () => {
    it("executes once, then replays byte-identical with Idempotent-Replayed and allow-listed headers only", async () => {
        await reset();
        const first = await call("h-replay", adminToken);
        expect(first.status).toBe(201);
        expect(first.headers.get("idempotent-replayed")).toBeNull();
        expect(first.headers.get("location")).toBe("/things/op-h-replay");
        expect(first.headers.get("content-type")).toContain("application/json");
        expect(
            first.headers.get("set-cookie"),
            "a handler-set cookie is never stored/replayed, nor sent",
        ).toBeNull();

        const again = await call("h-replay", adminToken);
        expect(again.status).toBe(201);
        expect(again.headers.get("idempotent-replayed")).toBe("true");
        expect(again.text, "byte-identical body").toBe(first.text);
        expect(again.headers.get("location")).toBe("/things/op-h-replay");
        expect(again.headers.get("set-cookie")).toBeNull();
        expect(again.headers.get("x-request-id")).not.toBe(first.json().requestId);
        expect(first.json().requestId, "replayed body keeps the ORIGINAL request id").toBeTruthy();
        expect(await state("h-replay")).toEqual({ effects: 1, records: 1 });
        expect(handlerRuns).toBe(1);
    });

    it("12 concurrent same-key requests through the full chain: one execution, identical bodies", async () => {
        await reset();
        const gun = latch();
        const all = Array.from({ length: 12 }, async () => {
            await gun.promise;
            return call("h-conc", adminToken);
        });
        gun.resolve();
        const results = await Promise.all(all);
        expect(
            results.filter(
                (r) => r.status === 201 && r.headers.get("idempotent-replayed") === null,
            ),
        ).toHaveLength(1);
        expect(results.every((r) => r.status === 201)).toBe(true);
        expect(new Set(results.map((r) => r.text)).size).toBe(1);
        expect(await state("h-conc")).toEqual({ effects: 1, records: 1 });
    });

    it("an in-flight winner makes same-key requests a retryable 409 with Retry-After; mismatch only after commit", async () => {
        await reset();
        holds.set("h-fl", latch());
        entered.set("h-fl", latch());
        const winner = call("h-fl", adminToken);
        await Promise.race([entered.get("h-fl")!.promise, guard(20_000, "winner never entered")]);

        const same = await call("h-fl", adminToken);
        const different = await call("h-fl", adminToken, { amount: 99 });
        expect(same.status).toBe(409);
        expect(same.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
        expect(
            different.status,
            "a mismatch cannot be reported while the winner is in flight",
        ).toBe(409);

        holds.get("h-fl")!.resolve();
        expect((await winner).status).toBe(201);
        const mismatch = await call("h-fl", adminToken, { amount: 99 });
        expect(mismatch.status).toBe(422);
        expect(mismatch.json().error?.code).toBe("IDEMPOTENCY_KEY_REUSED");
        expect((await call("h-fl", adminToken)).headers.get("idempotent-replayed")).toBe("true");
        expect(await state("h-fl")).toEqual({ effects: 1, records: 1 });
    });
});

describe("disconnect and timeout never permit a second execution", () => {
    it("client disconnects while the handler continues → it still commits; the retry replays", async () => {
        await reset();
        holds.set("h-dc", latch());
        entered.set("h-dc", latch());
        const req = http.request(`${base}/__r1/commands`, {
            method: "POST",
            headers: {
                ...bff(),
                authorization: `Bearer ${adminToken}`,
                "content-type": "application/json",
                "idempotency-key": "h-dc",
            },
        });
        req.on("error", () => undefined);
        const closed = new Promise<void>((r) => req.once("close", () => r()));
        req.end(JSON.stringify({ amount: 10 }));
        await Promise.race([entered.get("h-dc")!.promise, guard(20_000, "handler never entered")]);
        req.destroy();
        await closed;
        expect(await state("h-dc")).toEqual({ effects: 0, records: 0 });

        // The retry arrives while the abandoned execution is still in flight: it must NOT start a second execution.
        const duringFlight = await call("h-dc", adminToken);
        expect(duringFlight.status).toBe(409);
        expect(handlerRuns, "no second execution while the first is still running").toBe(1);

        holds.get("h-dc")!.resolve();
        // event-driven: wait until the first execution's record is committed
        for (let i = 0; i < 400; i += 1) {
            if ((await IdempotencyModel.countDocuments({ key: "h-dc" })) === 1) break;
            await new Promise((r) => setTimeout(r, 25));
        }
        const retry = await call("h-dc", adminToken);
        expect(retry.status).toBe(201);
        expect(retry.headers.get("idempotent-replayed")).toBe("true");
        expect(await state("h-dc")).toEqual({ effects: 1, records: 1 });
        expect(handlerRuns).toBe(1);
    });

    it("real RequestTimeoutMiddleware answers 503 while the work continues; the late write is ignored; retry replays", async () => {
        await reset();
        const miniExecutor = new IdempotencyExecutor({ waitBudgetMs: 200 });
        const slowHold = latch();
        const slowEntered = latch();
        let miniRuns = 0;
        const app = express();
        app.use(express.json());
        app.use((req: Request, _res: Response, next) => {
            req.staff = { id: "t-1", permissions: ["staff"] } as never;
            next();
        });
        app.use(new RequestTimeoutMiddleware(500).handle()); // the real middleware class, short budget
        app.post(
            "/slow",
            idempotentCommand(
                {
                    operationId: "r1http.slow",
                    retentionClass: "standard",
                    domainGuard: "test counter",
                },
                async ({ key, session }) => {
                    miniRuns += 1;
                    slowEntered.resolve();
                    await slowHold.promise; // outlives the 500 ms request budget
                    await effects().insertOne({ key }, { session });
                    return { status: 201, data: { id: key } };
                },
                { executor: miniExecutor },
            ),
        );
        app.use(ErrorMiddleware.handle());
        const mini = http.createServer(app);
        await new Promise<void>((r) => mini.listen(0, "127.0.0.1", r));
        const origin = `http://127.0.0.1:${(mini.address() as AddressInfo).port}`;
        const send = () =>
            raw(
                origin,
                "/slow",
                { "content-type": "application/json", "idempotency-key": "h-to" },
                "{}",
            );
        try {
            const first = await send();
            expect(first.status).toBe(503);
            expect(first.json().error?.code).toBe("REQUEST_TIMEOUT");
            expect(await state("h-to"), "nothing committed yet: the work is still running").toEqual(
                { effects: 0, records: 0 },
            );

            const duringFlight = await send(); // retry after the timeout while the first is still running
            expect([409, 503]).toContain(duringFlight.status);
            expect(miniRuns, "retry must not start a second execution").toBe(1);

            slowHold.resolve(); // the "timed out" work finishes and commits after the client got 503
            for (let i = 0; i < 400; i += 1) {
                if ((await IdempotencyModel.countDocuments({ key: "h-to" })) === 1) break;
                await new Promise((r) => setTimeout(r, 25));
            }
            const retry = await send();
            expect(retry.status).toBe(201);
            expect(retry.headers.get("idempotent-replayed")).toBe("true");
            expect(await state("h-to")).toEqual({ effects: 1, records: 1 });
            expect(miniRuns).toBe(1);
            // the server survived the late write
            expect((await send()).status).toBe(201);
        } finally {
            mini.closeAllConnections();
            await new Promise<void>((r) => mini.close(() => r()));
        }
    });
});

describe("ordering: authn → authz → validation → idempotency (I9)", () => {
    it("rejects before any claim: no BFF key, bad token, wrong role, bad body, missing key, unknown query", async () => {
        await reset();
        const noBff = await raw(
            base,
            "/__r1/commands",
            {
                authorization: `Bearer ${adminToken}`,
                "content-type": "application/json",
                "idempotency-key": "o1",
            },
            '{"amount":10}',
        );
        const badToken = await call("o2", "not-a-real-token");
        const forbidden = await call("o3", analystToken);
        const badBody = await call("o4", adminToken, { amount: -1 });
        const noKey = await call(undefined, adminToken);
        const unknownQuery = await call("o6", adminToken, { amount: 10 }, "?utm_source=x");
        const badDry = await call("o7", adminToken, { amount: 10 }, "?dryRun=maybe");
        const dupDry = await call("o8", adminToken, { amount: 10 }, "?dryRun=true&dryRun=true");
        expect([noBff.status, badToken.status, forbidden.status]).toEqual([401, 401, 403]);
        expect([
            badBody.status,
            noKey.status,
            unknownQuery.status,
            badDry.status,
            dupDry.status,
        ]).toEqual([400, 400, 400, 400, 400]);
        expect(noKey.json().error?.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
        expect(await IdempotencyModel.countDocuments({})).toBe(0);
        expect(await effects().countDocuments({})).toBe(0);
        expect(handlerRuns).toBe(0);
    });

    it("authorization is re-checked on retry: a role revoked after success gets 403, never a replay", async () => {
        await reset();
        expect((await call("o-rev", adminToken)).status).toBe(201);
        await StaffModel.updateOne({ _id: adminId }, { $set: { role: "analyst" } });
        try {
            const retry = await call("o-rev", adminToken);
            expect(retry.status).toBe(403);
            expect(retry.headers.get("idempotent-replayed")).toBeNull();
            expect(retry.json().success).toBe(false);
        } finally {
            await StaffModel.updateOne({ _id: adminId }, { $set: { role: "admin" } });
        }
        expect(await state("o-rev")).toEqual({ effects: 1, records: 1 });
    });
});

describe("query semantics (I6)", () => {
    it("a declared query value is part of the fingerprint; false ≡ absent; undeclared is rejected", async () => {
        await reset();
        expect((await call("q1", adminToken, { amount: 10 }, "")).status).toBe(201);
        const different = await call("q1", adminToken, { amount: 10 }, "?dryRun=true");
        expect(different.status).toBe(422);
        expect(different.json().error?.code).toBe("IDEMPOTENCY_KEY_REUSED");
        const explicitFalse = await call("q1", adminToken, { amount: 10 }, "?dryRun=false");
        expect(explicitFalse.status).toBe(201);
        expect(explicitFalse.headers.get("idempotent-replayed")).toBe("true");
        expect(await state("q1")).toEqual({ effects: 1, records: 1 });
    });
});
