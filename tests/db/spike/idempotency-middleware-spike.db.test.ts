/**
 * SPIKE B — the proposed idempotency flow through the REAL Express application.
 *
 * Real, unmodified project pieces in the request path: `AppFactory.create()` (request context, helmet, cors,
 * compression, body parsing, access logging, metrics, the real `RequestTimeoutMiddleware`, the real
 * `ErrorMiddleware`, the 404 handler), the real staff guards (`requireBff`, `authenticateStaff`,
 * `requirePermission`), real sessions created through the real login route, and real HTTP sockets.
 *
 * The ONLY test-only parts: (1) one route mounted on the real `apiRouter` at `/__spike/ops`, and (2) the
 * prototype v2 executor in this file (the production v2 executor does not exist yet). The request timeout
 * budget is set through the real `REQUEST_TIMEOUT_MS` env variable (see vitest.db.spike.config.ts); the
 * middleware itself is not replaced.
 *
 * Deterministic coordination: latches and barriers around the handler. Timers exist only where the product
 * itself is time-based (the real timeout middleware and the executor's bounded wait budget).
 * Observations are printed as `[SPIKE-B-OBSERVED]`.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Express, Request, Response } from "express";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import {
    BadRequestError,
    ConflictError,
    IdempotencyKeyRequiredError,
    IdempotencyKeyReusedError,
} from "@shared/errors/app.error.js";
import { withTransaction } from "@shared/database/transaction.js";
import { hashPassword } from "@shared/security/password.service.js";
import { asyncHandler } from "@utils/async.handler.js";

const BFF_SECRET = "test-bff-secret-0123456789-abcdefghijkl";
const PASSWORD = "Admin@123456";
const note = (id: string, value: unknown): void => {
    observed[id] = value;
    console.log(`[SPIKE-B-OBSERVED] ${id} ${JSON.stringify(value)}`);
};
const observed: Record<string, unknown> = {};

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

// ───────────── prototype v2 executor (same logic as T4, plus bounded wait → 409) ─────────────

const EXECUTOR_WAIT_BUDGET_MS = 250; // product-defined: how long a loser waits for an in-flight winner
interface Scope {
    actor: string;
    operation: string;
    key: string;
}
interface Work {
    status: number;
    body: string;
}
type Outcome =
    | { kind: "executed"; status: number; body: string }
    | { kind: "replay"; status: number; body: string }
    | { kind: "mismatch" };

const isTransient = (e: unknown): boolean =>
    (e as { errorLabelSet?: Set<string> }).errorLabelSet?.has("TransientTransactionError") === true;
const isDup = (e: unknown): boolean => (e as { code?: number }).code === 11000;
const fp = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex");

let transactionCallbackRuns = 0;
/** "project" = the existing withTransaction util (unbounded internal retry); "bounded" = own loop with a cap. */
let executorMode: "project" | "bounded" = "bounded";
const txOptions = { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } } as const;

/** One attempt per call: the caller owns retry/backoff/budget. Retries ONLY the commit on an unknown commit result. */
const transactionOnce = async <T>(
    fn: (session: mongoose.mongo.ClientSession) => Promise<T>,
): Promise<T> => {
    const session = mongoose.connection.getClient().startSession();
    try {
        session.startTransaction(txOptions);
        const result = await fn(session);
        for (let commitTry = 0; ; commitTry += 1) {
            try {
                await session.commitTransaction();
                return result;
            } catch (e) {
                const labels = (e as { errorLabelSet?: Set<string> }).errorLabelSet;
                if (labels?.has("UnknownTransactionCommitResult") && commitTry < 3) continue;
                throw e;
            }
        }
    } catch (e) {
        await session.abortTransaction().catch(() => undefined);
        throw e;
    } finally {
        await session.endSession();
    }
};
const idem = () => mongoose.connection.db!.collection("sb_idempotency");
const effects = () => mongoose.connection.db!.collection("sb_effects");

const execute = async (
    scope: Scope,
    fingerprint: string,
    work: () => Promise<Work>,
    insideTransaction: (session: mongoose.mongo.ClientSession) => Promise<void>,
): Promise<Outcome> => {
    const started = Date.now();
    for (let attempt = 0; ; attempt += 1) {
        const existing = await idem().findOne(scope, { readConcern: { level: "majority" } });
        if (existing) {
            if (existing.fingerprint !== fingerprint) return { kind: "mismatch" };
            const r = existing.response as Work;
            return { kind: "replay", status: r.status, body: r.body };
        }
        try {
            const runTx: typeof transactionOnce =
                executorMode === "project" ? withTransaction : transactionOnce;
            const out = await runTx(async (session) => {
                transactionCallbackRuns += 1;
                await idem().insertOne(
                    { ...scope, fingerprint, createdAt: new Date() },
                    { session },
                );
                await insideTransaction(session);
                const result = await work();
                await idem().updateOne(scope, { $set: { response: result } }, { session });
                return result;
            });
            return { kind: "executed", ...out };
        } catch (e) {
            if (!(isDup(e) || isTransient(e))) throw e;
            if (Date.now() - started > EXECUTOR_WAIT_BUDGET_MS) {
                throw new ConflictError(
                    "A request with this Idempotency-Key is still in progress",
                    {
                        details: { retryAfterSeconds: 1 },
                    },
                );
            }
            await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 20))); // jittered backoff
        }
    }
};

// ───────────── the mounted spike route (real guards, prototype executor) ─────────────

/** Test seams, keyed by idempotency key. */
const holds = new Map<string, Latch>();
const insideTx = new Map<string, Latch>();
const committed = new Map<string, Latch<string>>();
const served = new Map<string, string>();
const lateWriteErrors: string[] = [];
const requestIdHeader = (res: Response): string => String(res.getHeader("x-request-id") ?? "");

const handler = asyncHandler(async (req: Request, res: Response) => {
    // 1. validation BEFORE any claim: unknown query, query shape, key, body
    const allowedQuery = new Set(["dryRun"]);
    for (const [name, value] of Object.entries(req.query)) {
        if (!allowedQuery.has(name)) throw new BadRequestError(`Unknown query parameter: ${name}`);
        if (typeof value !== "string" || !["true", "false"].includes(value)) {
            throw new BadRequestError("dryRun must be a single true|false value");
        }
    }
    const key = req.header("idempotency-key");
    if (!key || key.length > 64 || /\s/.test(key)) throw new IdempotencyKeyRequiredError();
    const body = req.body as { amount?: unknown };
    if (typeof body?.amount !== "number" || body.amount <= 0)
        throw new BadRequestError("amount must be > 0");
    const dryRun = req.query.dryRun === "true";

    const scope: Scope = { actor: `staff:${req.staff!.id}`, operation: "spike.op", key };
    const fingerprint = fp({ m: req.method, op: "spike.op", body, q: { dryRun } });

    const out = await execute(
        scope,
        fingerprint,
        async () => ({
            status: 201,
            body: JSON.stringify({
                success: true,
                statusCode: 201,
                message: "Created",
                data: { id: `op-${key}`, status: "created", dryRun },
                requestId: requestIdHeader(res),
            }),
        }),
        async (session) => {
            if (holds.has(key)) insideTx.get(key)?.resolve(); // tell the test the transaction is open
            await holds.get(key)?.promise; // optional deterministic hold
            await effects().insertOne({ key, actor: scope.actor }, { session });
        },
    ).catch((e: unknown) => {
        if (e instanceof ConflictError) res.setHeader("Retry-After", "1");
        throw e;
    });

    if (out.kind === "mismatch") throw new IdempotencyKeyReusedError();
    if (out.kind === "executed") {
        served.set(key, out.body);
        committed.get(key)?.resolve(out.body);
    }
    try {
        res.status(out.status).type("application/json");
        if (out.kind === "replay") res.setHeader("Idempotent-Replayed", "true");
        res.send(out.body);
    } catch (e) {
        lateWriteErrors.push(String((e as Error).message));
        throw e;
    }
});

// ───────────── infrastructure ─────────────

let replSet: MongoMemoryReplSet;
let app: Express;
let server: http.Server;
let base = "";
let ipCounter = 0;
const bff = () => ({
    "x-staff-bff-key": BFF_SECRET,
    "x-staff-client-ip": `10.9.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const seed = async (email: string, role: StaffRole) =>
    staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(PASSWORD),
    });

const signIn = async (email: string): Promise<string> => {
    const res = await fetch(`${base}/api/v1/staff/auth/login`, {
        method: "POST",
        headers: { ...bff(), "content-type": "application/json" },
        body: JSON.stringify({ email, password: PASSWORD }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { token: string } }).data.token;
};

interface Reply {
    readonly status: number;
    readonly headers: { get: (name: string) => string | null };
    text: () => Promise<string>;
    json: () => Promise<unknown>;
}
const noKeepAlive = new http.Agent({ keepAlive: false });
const rawRequest = (
    path: string,
    method: string,
    headers: Record<string, string>,
    body?: string,
): Promise<Reply> =>
    new Promise((resolve, reject) => {
        const req = http.request(
            `${base}${path}`,
            { method, headers, agent: noKeepAlive },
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
                        text: async () => text,
                        json: async () => JSON.parse(text) as unknown,
                    });
                });
                res.on("error", reject);
            },
        );
        req.on("error", reject);
        if (body !== undefined) req.write(body);
        req.end();
    });

const call = (
    key: string | undefined,
    token: string,
    body: unknown = { amount: 10 },
    query = "",
    extra: Record<string, string> = {},
): Promise<Reply> =>
    rawRequest(
        `/__spike/ops${query}`,
        "POST",
        {
            ...bff(),
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            ...(key !== undefined && { "idempotency-key": key }),
            ...extra,
        },
        JSON.stringify(body),
    );

beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({
        binary: { version: process.env.MONGOMS_VERSION ?? "8.2.6" },
        replSet: { count: 1, storageEngine: "wiredTiger", ip: "127.0.0.1" },
    });
    await mongoose.connect(replSet.getUri(), {
        dbName: "spike_b",
        serverSelectionTimeoutMS: 10_000,
    });
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
    ]);
    await idem().createIndex({ actor: 1, operation: 1, key: 1 }, { unique: true });

    // mount the spike route on the REAL router, behind the REAL guards
    apiRouter.post(
        "/__spike/ops",
        requireBff(),
        authenticateStaff(),
        requirePermission("staff"),
        handler,
    );
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { env } = await import("@config/env.js");
    note("environment", {
        requestTimeoutMs: env.REQUEST_TIMEOUT_MS,
        executorWaitBudgetMs: EXECUTOR_WAIT_BUDGET_MS,
        realMiddleware:
            "AppFactory.create (context, helmet, cors, compression, json, logger, metrics, RequestTimeoutMiddleware, ErrorMiddleware)",
        realGuards:
            "requireBff, authenticateStaff, requirePermission('staff'), real login + sessions",
    });
}, 180_000);

afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    if (process.env.SPIKE_B_RESULTS_FILE)
        writeFileSync(process.env.SPIKE_B_RESULTS_FILE, JSON.stringify(observed, null, 2));
    await mongoose.disconnect();
    await replSet?.stop({ doCleanup: true, force: true });
});

const reset = async (): Promise<void> => {
    await idem().deleteMany({});
    await effects().deleteMany({});
    holds.clear();
    insideTx.clear();
    committed.clear();
    served.clear();
    lateWriteErrors.length = 0;
};
const counts = async (key: string) => ({
    effects: await effects().countDocuments({ key }),
    records: await idem().countDocuments({ key }),
});

// ───────────── scenarios ─────────────

describe("Spike B — real middleware chain", () => {
    let adminToken = "";
    let analystToken = "";
    let adminId = "";
    beforeAll(async () => {
        const admin = await seed("spikeb-admin@test.dev", "admin");
        adminId = String(admin._id);
        await seed("spikeb-analyst@test.dev", "analyst");
        adminToken = await signIn("spikeb-admin@test.dev");
        analystToken = await signIn("spikeb-analyst@test.dev");
    });

    it("B1 client disconnects while the handler continues → commit still happens; retry replays byte-identical", async () => {
        await reset();
        const key = "b1";
        holds.set(key, latch());
        insideTx.set(key, latch());
        committed.set(key, latch<string>());

        const clientReq = http.request(`${base}/__spike/ops`, {
            method: "POST",
            headers: {
                ...bff(),
                authorization: `Bearer ${adminToken}`,
                "content-type": "application/json",
                "idempotency-key": key,
            },
        });
        clientReq.on("error", () => undefined);
        const closed = new Promise<void>((r) => clientReq.once("close", () => r()));
        clientReq.end(JSON.stringify({ amount: 10 }));
        await Promise.race([insideTx.get(key)!.promise, guard(20_000, "transaction never opened")]);
        clientReq.destroy(); // disconnect while the server-side transaction is open
        await closed;
        expect(await counts(key), "nothing committed yet").toEqual({ effects: 0, records: 0 });

        holds.get(key)!.resolve();
        const original = await Promise.race([
            committed.get(key)!.promise,
            guard(20_000, "never committed"),
        ]);
        expect(await counts(key)).toEqual({ effects: 1, records: 1 });

        const retry = await call(key, adminToken);
        const text = await retry.text();
        expect(retry.status).toBe(201);
        expect(retry.headers.get("idempotent-replayed")).toBe("true");
        expect(text, "byte-identical to the stored original").toBe(original);
        expect(retry.headers.get("set-cookie")).toBeNull();
        expect(await counts(key)).toEqual({ effects: 1, records: 1 });
        note("B1", {
            lateWriteErrors: [...lateWriteErrors],
            replayStatus: retry.status,
            byteIdentical: true,
            originalRequestIdInBody: (JSON.parse(text) as { requestId: string }).requestId,
            retryRequestIdHeader: retry.headers.get("x-request-id"),
        });
    });

    it("B2 real request-timeout fires (503) while the handler continues; eventual commit; same-key retry replays", async () => {
        await reset();
        const key = "b2";
        holds.set(key, latch());
        insideTx.set(key, latch());
        committed.set(key, latch<string>());

        const t0 = Date.now();
        const first = await call(key, adminToken);
        const firstBody = (await first.json()) as { success: boolean; error?: { code: string } };
        const elapsed = Date.now() - t0;
        expect(first.status).toBe(503);
        expect(firstBody.error?.code).toBe("REQUEST_TIMEOUT");
        expect(
            await counts(key),
            "handler is still inside its transaction: nothing committed",
        ).toEqual({ effects: 0, records: 0 });

        holds.get(key)!.resolve(); // the "timed out" handler now finishes
        const original = await Promise.race([
            committed.get(key)!.promise,
            guard(20_000, "never committed"),
        ]);
        expect(await counts(key), "work committed after the client already got 503").toEqual({
            effects: 1,
            records: 1,
        });

        const retry = await call(key, adminToken);
        const text = await retry.text();
        expect(retry.status).toBe(201);
        expect(retry.headers.get("idempotent-replayed")).toBe("true");
        expect(text).toBe(original);
        expect(await counts(key)).toEqual({ effects: 1, records: 1 });

        // the server must still be healthy after a late write on an already-answered request
        const health = await fetch(`${base}/health/live`).catch(() => null);
        note("B2", {
            timeoutResponseMs: elapsed,
            timeoutStatus: first.status,
            timeoutCode: firstBody.error?.code,
            lateWriteErrors: [...lateWriteErrors],
            serverStillServing: health ? health.status : "no /health/live route reached",
            replayStatus: retry.status,
        });
    });

    it("B3 same-key concurrency through the full chain: one execution, identical bodies", async () => {
        await reset();
        const key = "b3";
        transactionCallbackRuns = 0;
        const gun = latch();
        const N = 12;
        const all = Array.from({ length: N }, async () => {
            await gun.promise;
            const res = await call(key, adminToken);
            return {
                status: res.status,
                replayed: res.headers.get("idempotent-replayed"),
                text: await res.text(),
            };
        });
        gun.resolve();
        const results = await Promise.all(all);
        const executed = results.filter((r) => r.status === 201 && r.replayed === null);
        const replays = results.filter((r) => r.status === 201 && r.replayed === "true");
        const others = results.filter((r) => r.status !== 201);
        expect(executed).toHaveLength(1);
        expect(await counts(key)).toEqual({ effects: 1, records: 1 });
        expect(new Set([...executed, ...replays].map((r) => r.text)).size).toBe(1);
        note("B3", {
            requests: N,
            executed: executed.length,
            replays: replays.length,
            otherStatuses: others.map((o) => o.status),
            transactionCallbackRuns,
        });
    });

    it("B4a HAZARD: with the project's withTransaction the loser spins inside it until the real timeout answers 503", async () => {
        await reset();
        executorMode = "project";
        try {
            const key = "b4a";
            holds.set(key, latch());
            insideTx.set(key, latch());
            committed.set(key, latch<string>());
            transactionCallbackRuns = 0;
            const winner = call(key, adminToken);
            await Promise.race([
                insideTx.get(key)!.promise,
                guard(20_000, "winner never opened tx"),
            ]);
            const t0 = Date.now();
            const loser = await call(key, adminToken);
            const loserMs = Date.now() - t0;
            const spins = transactionCallbackRuns;
            holds.get(key)!.resolve();
            const w = await winner;
            expect(
                loser.status,
                "executor budget never gets control; the real timeout middleware answers",
            ).toBe(503);
            await Promise.race([
                committed.get(key)!.promise,
                guard(20_000, "winner never committed"),
            ]);
            expect(await counts(key)).toEqual({ effects: 1, records: 1 });
            note("B4a", {
                loserStatus: loser.status,
                loserMs,
                transactionCallbackRunsWhileWaiting: spins,
                winnerStatus: w ? w.status : "winner connection ended",
                conclusion:
                    "production executor must NOT rely on withTransaction's internal retry for the claim insert",
            });
        } finally {
            executorMode = "bounded";
        }
    });

    it("B4 in-flight winner + same key arrives: loser gets 409 + Retry-After; mismatch is detectable only after commit", async () => {
        await reset();
        const key = "b4";
        holds.set(key, latch());
        insideTx.set(key, latch());
        committed.set(key, latch<string>());

        const winner = call(key, adminToken, { amount: 10 }).catch(() => null);
        await Promise.race([insideTx.get(key)!.promise, guard(20_000, "winner never opened tx")]);

        const sameWhileInFlight = await call(key, adminToken, { amount: 10 });
        const mismatchWhileInFlight = await call(key, adminToken, { amount: 99 });
        const s1 = {
            status: sameWhileInFlight.status,
            retryAfter: sameWhileInFlight.headers.get("retry-after"),
        };
        const s2 = {
            status: mismatchWhileInFlight.status,
            retryAfter: mismatchWhileInFlight.headers.get("retry-after"),
        };
        expect(s1.status).toBe(409);
        expect(s1.retryAfter).toBe("1");
        expect(s2.status).toBe(409);

        holds.get(key)!.resolve();
        const w = await winner;
        expect(w?.status, "winner released well inside the 1.2 s timeout").toBe(201);
        const mismatchAfter = await call(key, adminToken, { amount: 99 });
        const mismatchBody = (await mismatchAfter.json()) as { error: { code: string } };
        expect(mismatchAfter.status).toBe(422);
        expect(mismatchBody.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
        const sameAfter = await call(key, adminToken, { amount: 10 });
        expect(sameAfter.status).toBe(201);
        expect(sameAfter.headers.get("idempotent-replayed")).toBe("true");
        expect(await counts(key)).toEqual({ effects: 1, records: 1 });
        note("B4", {
            sameBodyWhileInFlight: s1,
            differentBodyWhileInFlight: s2,
            mismatchAfterCommit: mismatchAfter.status,
            sameAfterCommit: "replay",
        });
    });

    it("B5 authentication and authorization ordering, including replay after a role change", async () => {
        await reset();
        const noBff = await fetch(`${base}/__spike/ops`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${adminToken}`,
                "content-type": "application/json",
                "idempotency-key": "b5a",
            },
            body: JSON.stringify({ amount: 10 }),
        });
        const badToken = await call("b5b", "not-a-real-token");
        const forbidden = await call("b5c", analystToken);
        expect([noBff.status, badToken.status, forbidden.status]).toEqual([401, 401, 403]);
        for (const k of ["b5a", "b5b", "b5c"])
            expect(await counts(k), `no record/effect for ${k}`).toEqual({
                effects: 0,
                records: 0,
            });

        const ok = await call("b5d", adminToken);
        expect(ok.status).toBe(201);
        await StaffModel.updateOne({ _id: adminId }, { $set: { role: "analyst" } }); // permission revoked
        const afterRevoke = await call("b5d", adminToken);
        const afterBody = (await afterRevoke.json()) as { success: boolean };
        await StaffModel.updateOne({ _id: adminId }, { $set: { role: "admin" } });
        expect(afterRevoke.status, "revoked permission must not receive a replay").toBe(403);
        expect(afterBody.success).toBe(false);
        expect(await counts("b5d")).toEqual({ effects: 1, records: 1 });
        note("B5", {
            noBff: noBff.status,
            badToken: badToken.status,
            forbiddenRole: forbidden.status,
            replayAfterRoleRevoked: afterRevoke.status,
        });
    });

    it("B6 validation happens before claim: nothing is recorded for invalid requests", async () => {
        await reset();
        const noKey = await call(undefined, adminToken);
        const badBody = await call("b6b", adminToken, { amount: -1 });
        const unknownQuery = await call("b6c", adminToken, { amount: 10 }, "?utm_source=x");
        const badDry = await call("b6d", adminToken, { amount: 10 }, "?dryRun=maybe");
        const dupDry = await call("b6e", adminToken, { amount: 10 }, "?dryRun=true&dryRun=true");
        const noKeyBody = (await noKey.json()) as { error: { code: string } };
        expect(noKey.status).toBe(400);
        expect(noKeyBody.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
        expect([badBody.status, unknownQuery.status, badDry.status, dupDry.status]).toEqual([
            400, 400, 400, 400,
        ]);
        expect(await idem().countDocuments({})).toBe(0);
        expect(await effects().countDocuments({})).toBe(0);
        note("B6", {
            missingKey: noKey.status,
            badBody: badBody.status,
            unknownQuery: unknownQuery.status,
            badDryRun: badDry.status,
            duplicatedDryRun: dupDry.status,
        });
    });

    it("T16 query semantics: declared query is fingerprinted; undeclared is rejected; same query replays", async () => {
        await reset();
        const a = await call("t16", adminToken, { amount: 10 }, "");
        const diff = await call("t16", adminToken, { amount: 10 }, "?dryRun=true");
        const diffBody = (await diff.json()) as { error: { code: string } };
        const explicitFalse = await call("t16", adminToken, { amount: 10 }, "?dryRun=false");
        const same = await call("t16", adminToken, { amount: 10 }, "");
        const undeclared = await call("t16", adminToken, { amount: 10 }, "?utm=1");
        expect(a.status).toBe(201);
        expect(diff.status).toBe(422);
        expect(diffBody.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
        expect(
            explicitFalse.status,
            "dryRun=false canonicalizes to the same meaning as absent",
        ).toBe(201);
        expect(explicitFalse.headers.get("idempotent-replayed")).toBe("true");
        expect(same.headers.get("idempotent-replayed")).toBe("true");
        expect(undeclared.status).toBe(400);
        expect(await counts("t16")).toEqual({ effects: 1, records: 1 });
        note("T16", {
            declaredQueryDiffers: diff.status,
            explicitFalseVsAbsent: "replay",
            undeclaredQuery: undeclared.status,
        });
    });

    it("B7 contention latency through the full chain (measurement, correctness asserted)", async () => {
        await reset();
        transactionCallbackRuns = 0;
        const pct = (xs: number[], p: number): number =>
            [...xs].sort((a, b) => a - b)[
                Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))
            ]!;
        const run = async (keys: string[]) => {
            const gun = latch();
            const all = keys.map(async (k) => {
                await gun.promise;
                const t = Date.now();
                const res = await call(k, adminToken);
                await res.text();
                return { ms: Date.now() - t, status: res.status };
            });
            gun.resolve();
            return Promise.all(all);
        };
        const N = 40;
        transactionCallbackRuns = 0;
        const same = await run(Array.from({ length: N }, () => "b7same"));
        const sameRuns = transactionCallbackRuns;
        transactionCallbackRuns = 0;
        const distinct = await run(Array.from({ length: N }, (_, i) => `b7d-${i}`));
        const distinctRuns = transactionCallbackRuns;
        expect(await effects().countDocuments({ key: "b7same" })).toBe(1);
        expect(await effects().countDocuments({ key: /^b7d-/ })).toBe(N);
        const summary = (xs: Array<{ ms: number; status: number }>) => ({
            p50: pct(
                xs.map((x) => x.ms),
                50,
            ),
            p95: pct(
                xs.map((x) => x.ms),
                95,
            ),
            max: Math.max(...xs.map((x) => x.ms)),
            statuses: Object.fromEntries(
                [...new Set(xs.map((x) => x.status))].map((s) => [
                    s,
                    xs.filter((x) => x.status === s).length,
                ]),
            ),
        });
        note("B7", {
            requestsEach: N,
            sameKey: { ...summary(same), transactionCallbackRuns: sameRuns },
            distinctKeys: { ...summary(distinct), transactionCallbackRuns: distinctRuns },
            note: "single node, in-process, tiny work; indicates retry amplification, not production capacity",
        });
    });
});
