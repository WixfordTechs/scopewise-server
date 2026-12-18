/**
 * T4 SPIKE — proves (or refutes) the MongoDB transaction behaviour that the proposed idempotency architecture
 * (IDEMPOTENCY_ARCHITECTURE_PROPOSAL_2026-12-14.md, section 3) relies on. NOT production code and NOT part of
 * the approved test suite: it lives in tests/db/spike/ and uses its own `t4_*` collections and a prototype
 * executor defined in this file. It runs against a REAL single-node MongoDB replica set (mongodb-memory-server)
 * started with `enableTestCommands` (needed for the failCommand fail points); no mock stands in for MongoDB.
 *
 * Synchronisation uses explicit latches/barriers. The only timers are hang guards that FAIL the test; they are
 * never what makes a scenario deterministic. The one place that waits on a server-side background process is
 * marked `condition poll` below.
 *
 * Observations are printed as `[T4-OBSERVED] {...}` and (if T4_RESULTS_FILE is set) written to that file.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTransaction } from "@shared/database/transaction.js";

const { Binary } = mongoose.mongo;
type ClientSession = mongoose.mongo.ClientSession;

// ───────────────────────────── infrastructure ─────────────────────────────

let replSet: MongoMemoryReplSet;
const liveChildren = new Set<ReturnType<typeof spawn>>();
const orphanSessions: Array<{ id: unknown }> = [];
let uri = "";
const dbName = "t4_spike";
const observed: Record<string, unknown> = {};
const note = (id: string, value: unknown): void => {
    observed[id] = value;
    console.log(`[T4-OBSERVED] ${id} ${JSON.stringify(value)}`);
};

const txOptions = { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } } as const;

const col = (name: string) => mongoose.connection.db!.collection(name);
const idem = () => col("t4_idempotency");
const effects = () => col("t4_effects");
const ledger = () => col("t4_ledger");
const ledgerLines = () => col("t4_ledger_lines");
const admin = () => mongoose.connection.db!.admin();

interface Latch<T = void> {
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
}
const latch = <T = void>(): Latch<T> => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
        resolve = r;
    });
    return { promise, resolve };
};
/** Hang guard: rejects (fails the test) if a supposedly deterministic step never happens. */
const guard = (ms: number, label: string): Promise<never> =>
    new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`HANG GUARD: ${label}`)), ms).unref();
    });

interface ErrInfo {
    name: string;
    code?: number;
    codeName?: string;
    labels: string[];
    message: string;
}
const errInfo = (e: unknown): ErrInfo => {
    const err = e as {
        name?: string;
        code?: number;
        codeName?: string;
        errorLabelSet?: Set<string>;
        message?: string;
    };
    return {
        name: err.name ?? "?",
        ...(err.code !== undefined && { code: err.code }),
        ...(err.codeName !== undefined && { codeName: err.codeName }),
        labels: [...(err.errorLabelSet ?? [])],
        message: String(err.message ?? e).slice(0, 160),
    };
};
const isTransient = (e: unknown): boolean =>
    (e as { errorLabelSet?: Set<string> }).errorLabelSet?.has("TransientTransactionError") === true;
const isDuplicateKey = (e: unknown): boolean => (e as { code?: number }).code === 11000;
const dupPattern = (e: unknown): string[] =>
    Object.keys((e as { keyPattern?: Record<string, number> }).keyPattern ?? {});

const fp = (value: unknown): string =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");

const setFailPoint = (data: Record<string, unknown>, times = 1): Promise<unknown> =>
    admin().command({ configureFailPoint: "failCommand", mode: { times }, data });
const clearFailPoint = (): Promise<unknown> =>
    admin().command({ configureFailPoint: "failCommand", mode: "off" });

beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({
        binary: { version: process.env.MONGOMS_VERSION ?? "8.2.6" },
        replSet: { count: 1, storageEngine: "wiredTiger", ip: "127.0.0.1" },
        instanceOpts: [{ args: ["--setParameter", "enableTestCommands=1"] }],
    });
    uri = replSet.getUri();
    // ── environment preflight: fail loudly with an actionable message instead of a confusing test failure ──
    const ver = process.env.MONGOMS_VERSION ?? "8.2.6";
    if (!/^[89]\./.test(ver))
        throw new Error(
            `PREFLIGHT: MongoDB ${ver} unsupported; spike needs 8.x (set MONGOMS_VERSION)`,
        );
    if (new URL(uri).port === "27017") throw new Error("refusing the default MongoDB port");
    await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 10_000 });
    const info = await mongoose.connection.db!.admin().serverInfo();
    const hello = (await mongoose.connection.db!.admin().command({ hello: 1 })) as {
        setName?: string;
    };
    if (!hello.setName) throw new Error("PREFLIGHT: not a replica set; transactions need one");
    try {
        await mongoose.connection
            .db!.admin()
            .command({ configureFailPoint: "failCommand", mode: "off" });
    } catch (e) {
        throw new Error("PREFLIGHT: failCommand unavailable (enableTestCommands=1 missing?)", {
            cause: e,
        });
    }
    note("environment", {
        mongod: info.version,
        topology: "single-node replica set (mongodb-memory-server)",
        mongoose: mongoose.version,
        driver: "mongodb (bundled with mongoose)",
        txOptions,
        withTransaction: "src/shared/database/transaction.ts (mongoose.connection.transaction)",
    });
}, 180_000);

afterAll(async () => {
    // deterministic cleanup: no child process or server-side orphan transaction may outlive the suite
    for (const c of liveChildren) if (c.exitCode === null && !c.killed) c.kill("SIGKILL");
    if (orphanSessions.length) {
        await mongoose.connection.db
            ?.admin()
            .command({ killSessions: orphanSessions })
            .catch(() => undefined);
    }
    const file = process.env.T4_RESULTS_FILE;
    if (file) writeFileSync(file, JSON.stringify(observed, null, 2));
    await mongoose.disconnect();
    await replSet?.stop({ doCleanup: true, force: true });
});

const resetCollections = async (): Promise<void> => {
    await clearFailPoint().catch(() => undefined);
    for (const name of ["t4_idempotency", "t4_effects", "t4_ledger", "t4_ledger_lines"]) {
        // deleteMany, not drop(): a drop needs an exclusive lock and would wait for any orphaned transaction
        await col(name).deleteMany({});
    }
    await idem().createIndex({ actor: 1, operation: 1, key: 1 }, { unique: true });
    await effects().createIndex({ key: 1 });
    await ledger().createIndex({ businessKey: 1 }, { unique: true });
    await ledgerLines().createIndex({ businessKey: 1, line: 1 }, { unique: true });
};

// ───────────────────────────── prototype executor ─────────────────────────────
// A faithful prototype of the proposed flow: fast-path read → transaction(insert record, work, seal) → on
// duplicate-key/transient conflict, loop back to the fast path. Lives only in this file.

interface Scope {
    actor: string;
    operation: string;
    key: string;
}
interface WorkResult {
    status: number;
    body: string;
    ref?: string;
}
type Outcome =
    | { kind: "executed"; status: number; body: string; attempts: number }
    | { kind: "replay"; status: number; body: string }
    | { kind: "mismatch" }
    | { kind: "already_processed"; ref: string | null };

interface Hooks {
    onAttempt?: (attempt: number) => void | Promise<void>;
}

const execute = async (
    scope: Scope,
    fingerprint: string,
    work: (session: ClientSession, attempt: number) => Promise<WorkResult>,
    options: { maxBytes?: number; hooks?: Hooks; domainKey?: string } = {},
): Promise<Outcome> => {
    const maxBytes = options.maxBytes ?? 64 * 1024;
    let attempts = 0;
    for (let round = 0; round < 40; round += 1) {
        const existing = await idem().findOne(scope, { readConcern: { level: "majority" } });
        if (existing) {
            if (existing.fingerprint !== fingerprint) return { kind: "mismatch" };
            const response = existing.response as { status: number; body: string };
            return { kind: "replay", status: response.status, body: response.body };
        }
        try {
            const result = await withTransaction(async (session) => {
                attempts += 1;
                await options.hooks?.onAttempt?.(attempts);
                await idem().insertOne(
                    { ...scope, fingerprint, createdAt: new Date() },
                    { session },
                );
                const out = await work(session, attempts);
                if (Buffer.byteLength(out.body) > maxBytes) {
                    throw new Error("RESPONSE_TOO_LARGE");
                }
                await idem().updateOne(
                    scope,
                    {
                        $set: {
                            response: { status: out.status, body: out.body },
                            ref: out.ref ?? null,
                        },
                    },
                    { session },
                );
                return out;
            });
            return { kind: "executed", status: result.status, body: result.body, attempts };
        } catch (e) {
            if (isDuplicateKey(e)) {
                const pattern = dupPattern(e);
                if (pattern.includes("businessKey") && options.domainKey) {
                    const found = await ledger().findOne({ businessKey: options.domainKey });
                    return { kind: "already_processed", ref: found ? String(found._id) : null };
                }
                continue; // our own record key: loop to the fast path (replay or mismatch)
            }
            if (isTransient(e)) continue;
            throw e;
        }
    }
    throw new Error("execute: gave up");
};

const scopeOf = (key: string, operation = "op.test"): Scope => ({
    actor: "staff:1",
    operation,
    key,
});

// ───────────────────────────────── tests ─────────────────────────────────

describe("T4 spike — idempotency concurrency on a real MongoDB replica set", () => {
    it("T4-1 two raw transactions inserting the same unique key: what does MongoDB do?", async () => {
        await resetCollections();
        const client = mongoose.connection.getClient();
        const a = client.startSession();
        const b = client.startSession();
        const b2 = client.startSession();
        try {
            a.startTransaction(txOptions);
            await idem().insertOne({ ...scopeOf("k1"), fingerprint: "f", by: "A" }, { session: a });

            b.startTransaction(txOptions);
            let bError: unknown = null;
            let bBlocked = false;
            await Promise.race([
                idem()
                    .insertOne({ ...scopeOf("k1"), fingerprint: "f", by: "B" }, { session: b })
                    .catch((e: unknown) => {
                        bError = e;
                    }),
                guard(10_000, "B insert blocked while A is uncommitted").catch(() => {
                    bBlocked = true;
                }),
            ]);
            expect(bBlocked, "B must not block waiting for A").toBe(false);
            expect(bError, "B must not succeed while A is uncommitted").not.toBeNull();
            const whileInFlight = errInfo(bError);
            await b.abortTransaction().catch(() => undefined);

            await a.commitTransaction();

            b2.startTransaction(txOptions);
            let afterCommit: unknown = null;
            await idem()
                .insertOne({ ...scopeOf("k1"), fingerprint: "f", by: "B2" }, { session: b2 })
                .catch((e: unknown) => {
                    afterCommit = e;
                });
            expect(afterCommit).not.toBeNull();
            expect(isDuplicateKey(afterCommit)).toBe(true);
            await b2.abortTransaction().catch(() => undefined);

            expect(await idem().countDocuments({ key: "k1" })).toBe(1);
            note("T4-1", {
                whileFirstTransactionUncommitted: whileInFlight,
                transientLabelled: whileInFlight.labels.includes("TransientTransactionError"),
                afterFirstCommitted: errInfo(afterCommit),
            });
        } finally {
            await a.endSession();
            await b.endSession();
            await b2.endSession();
        }
    });

    it("T4-2 withTransaction (project util): the loser's retry loop, and no second effect", async () => {
        await resetCollections();
        const aHolding = latch();
        const releaseA = latch();
        let bAttempts = 0;
        let aCallbacks = 0;
        let safetyNetFired = false;
        const safety = setTimeout(() => {
            safetyNetFired = true;
            releaseA.resolve();
        }, 8_000);
        safety.unref();

        const a = withTransaction(async (session) => {
            aCallbacks += 1;
            await idem().insertOne({ ...scopeOf("k2"), fingerprint: "f", by: "A" }, { session });
            await effects().insertOne({ key: "k2", by: "A" }, { session });
            aHolding.resolve();
            await releaseA.promise; // A stays in flight until B has demonstrably retried
        });
        await aHolding.promise;

        let bError: unknown = null;
        const b = withTransaction(async (session) => {
            bAttempts += 1;
            if (bAttempts >= 3) releaseA.resolve();
            await idem().insertOne({ ...scopeOf("k2"), fingerprint: "f", by: "B" }, { session });
            await effects().insertOne({ key: "k2", by: "B" }, { session });
        }).catch((e: unknown) => {
            bError = e;
        });

        await Promise.all([a, b]);
        clearTimeout(safety);

        expect(safetyNetFired, "B's insert must fail fast, not wait for A").toBe(false);
        expect(bError).not.toBeNull();
        expect(isDuplicateKey(bError), "after A commits B must get DuplicateKey, not success").toBe(
            true,
        );
        expect(await effects().countDocuments({ key: "k2" }), "exactly one business effect").toBe(
            1,
        );
        expect(await effects().countDocuments({ key: "k2", by: "B" })).toBe(0);
        expect(await idem().countDocuments({ key: "k2" })).toBe(1);
        note("T4-2", {
            winnerCallbackRuns: aCallbacks,
            loserCallbackRuns: bAttempts,
            loserFinalError: errInfo(bError),
            observation:
                "withTransaction retries the loser's callback immediately and repeatedly while the winner is uncommitted (no backoff); it stops with DuplicateKey once the winner commits",
        });
    });

    it("T4-3 prototype executor: 20 concurrent same-key requests → exactly one effect, identical bytes", async () => {
        await resetCollections();
        const gun = latch();
        let workRuns = 0;
        const N = 20;
        const run = async (): Promise<Outcome> => {
            await gun.promise;
            return execute(scopeOf("k3"), fp({ amount: 10 }), async (session) => {
                workRuns += 1;
                await effects().insertOne({ key: "k3" }, { session });
                return {
                    status: 201,
                    body: JSON.stringify({ success: true, data: { id: "r-1", status: "created" } }),
                    ref: "r-1",
                };
            });
        };
        const all = Array.from({ length: N }, run);
        gun.resolve();
        const results = await Promise.all(all);

        const executed = results.filter((r) => r.kind === "executed");
        const replays = results.filter((r) => r.kind === "replay");
        expect(executed).toHaveLength(1);
        expect(replays).toHaveLength(N - 1);
        expect(await effects().countDocuments({ key: "k3" })).toBe(1);
        expect(await idem().countDocuments({ key: "k3" })).toBe(1);
        const bodies = new Set(
            results.map((r) => (r.kind === "executed" || r.kind === "replay" ? r.body : "")),
        );
        expect(bodies.size, "every caller sees byte-identical bodies").toBe(1);
        note("T4-3", {
            requests: N,
            executed: executed.length,
            replays: replays.length,
            workCallbackRuns: workRuns,
        });
    });

    it("T4-4 concurrent same key, different fingerprint → mismatch; the mismatching request runs no work", async () => {
        await resetCollections();
        const aWorkStarted = latch();
        const releaseA = latch();
        let bWorkRuns = 0;
        const a = execute(scopeOf("k4"), fp({ amount: 10 }), async (session) => {
            await effects().insertOne({ key: "k4", by: "A" }, { session });
            aWorkStarted.resolve();
            await releaseA.promise;
            return { status: 201, body: '{"ok":true}' };
        });
        await aWorkStarted.promise;
        const b = execute(
            scopeOf("k4"),
            fp({ amount: 99 }),
            async (session) => {
                bWorkRuns += 1;
                await effects().insertOne({ key: "k4", by: "B" }, { session });
                return { status: 201, body: '{"ok":true}' };
            },
            { hooks: { onAttempt: (n) => (n >= 2 ? releaseA.resolve() : undefined) } },
        );
        const [ra, rb] = await Promise.all([a, b]);
        expect(ra.kind).toBe("executed");
        expect(rb.kind).toBe("mismatch");
        expect(bWorkRuns, "B's business work must never run").toBe(0);
        expect(await effects().countDocuments({ key: "k4" })).toBe(1);
        note("T4-4", { a: ra.kind, b: rb.kind, mismatchingRequestWorkRuns: bWorkRuns });
    });

    it("T4-5 transient error mid-transaction (injected WriteConflict): callback re-runs, effect still once", async () => {
        await resetCollections();
        const runs: number[] = [];
        const outcome = await execute(scopeOf("k5"), fp({ x: 1 }), async (session, attempt) => {
            runs.push(attempt);
            if (attempt === 1) {
                // The next `insert` (the business effect) fails once with a transient write conflict.
                await setFailPoint({
                    failCommands: ["insert"],
                    errorCode: 112,
                    errorLabels: ["TransientTransactionError"],
                });
            }
            await effects().insertOne({ key: "k5", attempt }, { session });
            return { status: 201, body: '{"ok":true}' };
        });
        await clearFailPoint();
        expect(outcome.kind).toBe("executed");
        expect(runs, "the transaction body ran twice (retry)").toEqual([1, 2]);
        expect(await effects().countDocuments({ key: "k5" }), "but only one effect committed").toBe(
            1,
        );
        expect((await effects().findOne({ key: "k5" }))?.attempt).toBe(2);
        expect(await idem().countDocuments({ key: "k5" })).toBe(1);
        note("T4-5", { callbackRuns: runs, committedEffects: 1, committedFromAttempt: 2 });
    });

    it("T4-6 commit result reported with a write-concern error: commit is retried, state is consistent", async () => {
        await resetCollections();
        let callbackRuns = 0;
        const out = await (async () => {
            await setFailPoint({
                failCommands: ["commitTransaction"],
                writeConcernError: {
                    code: 64,
                    codeName: "WriteConcernFailed",
                    errmsg: "injected by T4 spike",
                },
            });
            try {
                return await execute(scopeOf("k6"), fp({ x: 1 }), async (session) => {
                    callbackRuns += 1;
                    await effects().insertOne({ key: "k6" }, { session });
                    return { status: 201, body: '{"ok":true}' };
                });
            } catch (e) {
                return e;
            } finally {
                await clearFailPoint();
            }
        })();
        const surfaced = out instanceof Error ? errInfo(out) : null;
        // Whatever the driver did, the database must be consistent: effect and record both present, once.
        expect(await effects().countDocuments({ key: "k6" })).toBe(1);
        expect(await idem().countDocuments({ key: "k6" })).toBe(1);
        // And a client retry must converge to a replay, never a second effect.
        const retry = await execute(scopeOf("k6"), fp({ x: 1 }), async (session) => {
            await effects().insertOne({ key: "k6", dup: true }, { session });
            return { status: 201, body: '{"ok":true}' };
        });
        expect(retry.kind).toBe("replay");
        expect(await effects().countDocuments({ key: "k6" })).toBe(1);
        note("T4-6", {
            firstCallSurfacedError: surfaced,
            firstCallKind: out instanceof Error ? "error" : (out as Outcome).kind,
            callbackRuns,
            retryKind: retry.kind,
        });
    });

    it("T4-7 process killed before commit: nothing visible; the orphan holds the key until it is reaped", async () => {
        await resetCollections();
        const LIFETIME_S = 5; // lowered from the 60 s default only to keep the test short
        await admin().command({ setParameter: 1, transactionLifetimeLimitSeconds: LIFETIME_S });
        const childPath = path.resolve("tests/db/spike/t4-child.cjs");
        const child = spawn(process.execPath, [childPath], {
            env: { PATH: process.env.PATH ?? "", T4_URI: uri, T4_DB: dbName, T4_KEY: "k7" },
            stdio: ["ignore", "pipe", "pipe"],
        });
        liveChildren.add(child);
        let stderr = "";
        child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
        const ready = latch<string>();
        let buffer = "";
        child.stdout.on("data", (d: Buffer) => {
            buffer += d.toString();
            const m = /READY ([0-9a-f]+)/.exec(buffer);
            if (m) ready.resolve(m[1]!);
        });
        const sessionHex = await Promise.race([
            ready.promise,
            guard(30_000, `child never became ready: ${stderr}`),
        ]);
        const lsid = { id: new Binary(Buffer.from(sessionHex, "hex"), Binary.SUBTYPE_UUID) };
        orphanSessions.push(lsid);
        const openTransactions = async (): Promise<number> =>
            (
                (await admin().command({ serverStatus: 1 })) as {
                    transactions: { currentOpen: number };
                }
            ).transactions.currentOpen;

        const exited = latch();
        child.once("exit", () => exited.resolve());
        child.kill("SIGKILL"); // crash before commit
        await exited.promise;
        try {
            const openRightAfterKill = await openTransactions();

            // nothing is visible: neither effect nor record
            expect(await effects().countDocuments({ key: "k7" })).toBe(0);
            expect(await idem().countDocuments({ key: "k7" })).toBe(0);

            // Retry the same key until it succeeds. Each failed attempt is recorded. condition poll: the
            // server's transaction reaper has no event to await; bounded by the deadline below.
            const client = mongoose.connection.getClient();
            const attempts: Array<{ afterMs: number; open: number; result: string }> = [];
            const started = Date.now();
            let succeeded = false;
            while (!succeeded && Date.now() - started < 90_000) {
                const s = client.startSession();
                const open = await openTransactions();
                try {
                    s.startTransaction(txOptions);
                    await idem().insertOne(
                        { ...scopeOf("k7"), fingerprint: "f", by: "retry" },
                        { session: s },
                    );
                    await effects().insertOne({ key: "k7", by: "retry" }, { session: s });
                    await s.commitTransaction();
                    succeeded = true;
                    attempts.push({ afterMs: Date.now() - started, open, result: "committed" });
                } catch (e) {
                    attempts.push({
                        afterMs: Date.now() - started,
                        open,
                        result: errInfo(e).codeName ?? errInfo(e).name,
                    });
                    await s.abortTransaction().catch(() => undefined);
                    await new Promise((r) => setTimeout(r, 200));
                } finally {
                    await s.endSession();
                }
            }
            expect(succeeded, "the key must become usable again").toBe(true);
            expect(
                await effects().countDocuments({ key: "k7" }),
                "exactly one effect overall",
            ).toBe(1);
            expect(await idem().countDocuments({ key: "k7" })).toBe(1);
            note("T4-7", {
                visibleAfterKill: { effects: 0, records: 0 },
                openServerTransactionsRightAfterKill: openRightAfterKill,
                transactionLifetimeLimitSecondsUsed: LIFETIME_S,
                defaultIs: 60,
                attemptsUntilKeyUsable: attempts.length,
                failedAttemptResults: [
                    ...new Set(
                        attempts.filter((a) => a.result !== "committed").map((a) => a.result),
                    ),
                ],
                msUntilKeyUsable: attempts.at(-1)?.afterMs,
                firstFewAttempts: attempts.slice(0, 3),
            });
        } finally {
            // never leak the orphan into other tests (it would block drops/DDL)
            await admin()
                .command({ killSessions: [lsid] })
                .catch(() => undefined);
            await admin().command({ setParameter: 1, transactionLifetimeLimitSeconds: 60 });
        }
    }, 120_000);

    it("T4-8 commit succeeds but the HTTP response is lost → exact replay, no second effect", async () => {
        await resetCollections();
        const handlerStarted = latch();
        const releaseHandler = latch();
        const committed = latch<string>();
        let firstExecution = true;
        let sentByServer = "";

        const app = express();
        app.use(express.json());
        app.post("/op", async (req, res, next) => {
            try {
                const key = String(req.header("idempotency-key"));
                const out = await execute(
                    scopeOf(key, "http.op"),
                    fp(req.body),
                    async (session) => {
                        if (firstExecution) {
                            firstExecution = false;
                            handlerStarted.resolve();
                            await releaseHandler.promise;
                        }
                        await effects().insertOne({ key }, { session });
                        return {
                            status: 201,
                            body: JSON.stringify({
                                success: true,
                                requestId: "req-original",
                                data: { id: "r-8" },
                            }),
                        };
                    },
                );
                if (out.kind === "executed" || out.kind === "replay") {
                    if (out.kind === "executed") {
                        sentByServer = out.body;
                        committed.resolve(out.body);
                    }
                    res.status(out.status).setHeader("content-type", "application/json");
                    if (out.kind === "replay") res.setHeader("idempotent-replayed", "true");
                    res.send(out.body); // original client's socket is gone: must not throw or change state
                } else {
                    res.status(422).end();
                }
            } catch (e) {
                next(e);
            }
        });
        const server = http.createServer(app);
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
        const port = (server.address() as AddressInfo).port;
        try {
            const firstClient = http.request({
                host: "127.0.0.1",
                port,
                path: "/op",
                method: "POST",
                headers: { "content-type": "application/json", "idempotency-key": "k8" },
            });
            firstClient.on("error", () => undefined); // destroy() may or may not emit 'error'; 'close' is always emitted
            const clientClosed = new Promise<void>((r) => firstClient.once("close", () => r()));
            firstClient.end(JSON.stringify({ amount: 5 }));
            await handlerStarted.promise; // the server handler is inside the transaction
            firstClient.destroy(); // client disconnects while the handler continues
            await clientClosed;
            releaseHandler.resolve();
            const original = await Promise.race([
                committed.promise,
                guard(20_000, "handler never committed"),
            ]);
            expect(
                await effects().countDocuments({ key: "k8" }),
                "operation committed despite disconnect",
            ).toBe(1);
            const retry = await fetch(`http://127.0.0.1:${port}/op`, {
                method: "POST",
                headers: { "content-type": "application/json", "idempotency-key": "k8" },
                body: JSON.stringify({ amount: 5 }),
            });
            const replayBody = await retry.text();
            expect(retry.status).toBe(201);
            expect(retry.headers.get("idempotent-replayed")).toBe("true");
            expect(replayBody, "byte-exact replay of the original response").toBe(original);
            expect(replayBody).toBe(sentByServer);
            expect(await effects().countDocuments({ key: "k8" })).toBe(1);
            note("T4-8", {
                disconnectedBeforeCommit: true,
                committed: true,
                replayStatus: retry.status,
                byteExact: true,
            });
        } finally {
            server.closeAllConnections();
            await new Promise<void>((r) => server.close(() => r()));
        }
    });

    it("T4-9 permanent business uniqueness stops duplicates independent of the idempotency record", async () => {
        await resetCollections();
        const intent = "release:M-1";
        const runWithKey = (key: string): Promise<Outcome> =>
            execute(
                scopeOf(key, "milestone.release"),
                fp({ milestone: "M-1" }),
                async (session) => {
                    const txn = await ledger().insertOne(
                        { businessKey: intent, at: new Date() },
                        { session },
                    );
                    await ledgerLines().insertMany(
                        [
                            { businessKey: intent, line: 1, account: "escrow", amount: -100 },
                            { businessKey: intent, line: 2, account: "agency", amount: 100 },
                        ],
                        { session },
                    );
                    return { status: 200, body: '{"released":true}', ref: String(txn.insertedId) };
                },
                { domainKey: intent },
            );

        // (a) two different keys, same intent, released together
        const gun = latch();
        const both = [runWithKey("kA"), runWithKey("kB")].map(async (p) => {
            await gun.promise;
            return p;
        });
        // (promises already started; the latch only orders result collection — start is concurrent by construction)
        gun.resolve();
        const [r1, r2] = await Promise.all(both);
        const kinds = [r1!.kind, r2!.kind].sort();
        expect(
            await ledger().countDocuments({ businessKey: intent }),
            "one ledger transaction",
        ).toBe(1);
        expect(
            await ledgerLines().countDocuments({ businessKey: intent }),
            "one set of lines",
        ).toBe(2);
        expect(kinds).toEqual(["already_processed", "executed"]);

        // (b) the first key's idempotency record has "expired" (deleted); the same key is retried
        await idem().deleteMany({ operation: "milestone.release" });
        const again = await runWithKey("kA");
        expect(again.kind).toBe("already_processed");
        expect(await ledger().countDocuments({ businessKey: intent })).toBe(1);
        expect(await ledgerLines().countDocuments({ businessKey: intent })).toBe(2);
        const sum = (await ledgerLines().find({ businessKey: intent }).toArray()).reduce(
            (s, l) => s + (l.amount as number),
            0,
        );
        expect(sum, "double-entry balance holds").toBe(0);
        note("T4-9", {
            concurrentDifferentKeys: kinds,
            ledgerTransactions: 1,
            ledgerLines: 2,
            retryAfterRecordExpiry: again.kind,
            balance: sum,
        });
    });

    it("T4-10 oversized response aborts before commit: no effect and no record", async () => {
        await resetCollections();
        let error: unknown = null;
        await execute(
            scopeOf("k10"),
            fp({ x: 1 }),
            async (session) => {
                await effects().insertOne({ key: "k10" }, { session });
                return { status: 200, body: "x".repeat(2048) };
            },
            { maxBytes: 1024 },
        ).catch((e: unknown) => {
            error = e;
        });
        expect((error as Error | null)?.message).toBe("RESPONSE_TOO_LARGE");
        expect(await effects().countDocuments({ key: "k10" })).toBe(0);
        expect(await idem().countDocuments({ key: "k10" })).toBe(0);
        note("T4-10", { error: "RESPONSE_TOO_LARGE", effects: 0, records: 0 });
    });
});
