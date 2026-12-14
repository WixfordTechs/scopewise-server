/**
 * R1 — bounded idempotency executor (docs/idempotency.md, proposal §3/§17.4), real MongoDB replica set.
 *
 * Invariants asserted (approved I4/I5/I7): the record is created already `completed` inside the SAME
 * transaction as the business effect; failed attempts leave nothing behind; same-key concurrency executes
 * once; in-flight conflicts return a retryable 409 (never an unbounded spin); an ambiguous commit is resolved
 * by a majority receipt lookup BEFORE any re-execution; replay is byte-identical; oversize aborts before commit;
 * expiry never weakens permanent business uniqueness.
 *
 * Faults here are SIMULATED around a REAL transaction (`runTransaction` seam). The real network-fault and
 * failover behaviour is proven separately by `pnpm test:db:spike` (tests/db/spike).
 */
import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { IdempotencyKeyReusedError, InternalServerError } from "@shared/errors/app.error.js";
import {
    IdempotencyExecutor,
    IdempotencyInFlightError,
    IdempotencyResponseTooLargeError,
    IdempotencyUnavailableError,
    retention_ms,
    transactionOnce,
    type ExecuteParams,
    type IdempotentResponse,
    type TransactionRunner,
} from "@shared/idempotency/idempotency.executor.js";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import type { IdempotencyScope } from "@shared/idempotency/idempotency.service.js";
import { connectIsolatedDb } from "./helpers.js";

let cleanup: () => Promise<void>;

const effects = () => mongoose.connection.db!.collection("r1_effects");
const ledger = () => mongoose.connection.db!.collection("r1_ledger");

beforeAll(async () => {
    cleanup = await connectIsolatedDb("idem-executor");
    await IdempotencyModel.init();
    await ledger().createIndex({ businessKey: 1 }, { unique: true });
});
afterAll(async () => {
    await cleanup();
});
beforeEach(async () => {
    await IdempotencyModel.deleteMany({});
    await effects().deleteMany({});
    await ledger().deleteMany({});
});

const scope = (key: string, over: Partial<IdempotencyScope> = {}): IdempotencyScope => ({
    actorType: "staff",
    actorId: "a1",
    operationId: "r1.op",
    apiVersion: "v1",
    key,
    ...over,
});
const ok = (id: string, extra: Partial<IdempotentResponse> = {}): IdempotentResponse => ({
    status: 201,
    body: JSON.stringify({ success: true, data: { id } }),
    ...extra,
});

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

/** Deterministic executor: no real sleeping, tiny budget unless a test needs the real default. */
const make = (over: ConstructorParameters<typeof IdempotencyExecutor>[0] = {}) =>
    new IdempotencyExecutor({ waitBudgetMs: 300, sleep: async () => undefined, ...over });

const params = (
    key: string,
    work: ExecuteParams["work"],
    over: Partial<ExecuteParams> = {},
): ExecuteParams => ({
    scope: scope(key),
    fingerprintInput: { amount: 10 },
    retentionClass: "standard",
    maxResponseBytes: 64 * 1024,
    work,
    ...over,
});

const addEffect = async (key: string, session: mongoose.mongo.ClientSession) => {
    await effects().insertOne({ key }, { session });
};
const count = (key: string) => effects().countDocuments({ key });
const records = (key: string) => IdempotencyModel.countDocuments({ key });

const transientError = (label: string): Error =>
    Object.assign(new Error(`simulated ${label}`), { errorLabelSet: new Set([label]) });

describe("execution and replay (I4, I7)", () => {
    it("creates the record already completed, atomically with the effect, and replays byte-identical", async () => {
        const executor = make();
        const first = await executor.execute(
            params("k1", async (s) => {
                await addEffect("k1", s);
                return ok("r-1", {
                    resourceRef: { type: "thing", id: "r-1" },
                    headers: { Location: "/things/r-1" },
                });
            }),
        );
        expect(first.kind).toBe("executed");
        const doc = await IdempotencyModel.findOne({ key: "k1" }).lean();
        expect(doc?.status).toBe("completed");
        expect(doc?.fpVersion).toBe(1);
        expect(doc?.responseStatus).toBe(201);
        expect(doc?.responseBytes).toBe(Buffer.byteLength(first.response.body));
        expect(doc?.resourceRef).toEqual({ type: "thing", id: "r-1" });
        expect(doc?.claimId).toBeTruthy();
        expect(await count("k1")).toBe(1);

        let runs = 0;
        const replay = await executor.execute(
            params("k1", async () => {
                runs += 1;
                return ok("other");
            }),
        );
        expect(replay.kind).toBe("replay");
        expect(runs, "replay must not run the work").toBe(0);
        expect(replay.response.body).toBe(first.response.body);
        expect(replay.response.status).toBe(201);
        expect(replay.response.headers).toEqual({ Location: "/things/r-1" });
    });

    it("stores only allow-listed headers (never Set-Cookie/Authorization)", async () => {
        const executor = make();
        await executor.execute(
            params("k-h", async (s) => {
                await addEffect("k-h", s);
                return ok("x", {
                    headers: {
                        Location: "/x",
                        "Set-Cookie": "sid=secret",
                        Authorization: "Bearer t",
                    },
                });
            }),
        );
        const doc = await IdempotencyModel.findOne({ key: "k-h" }).lean();
        expect(Object.keys(doc?.responseHeaders ?? {}).map((h) => h.toLowerCase())).toEqual([
            "location",
        ]);
    });

    it("a rejected attempt leaves NO record and NO effect, and a retry runs once", async () => {
        const executor = make();
        await expect(
            executor.execute(
                params("k-fail", async (s) => {
                    await addEffect("k-fail", s);
                    throw new InternalServerError("boom");
                }),
            ),
        ).rejects.toThrow("boom");
        expect(await count("k-fail")).toBe(0);
        expect(await records("k-fail")).toBe(0);

        const retry = await executor.execute(
            params("k-fail", async (s) => {
                await addEffect("k-fail", s);
                return ok("r");
            }),
        );
        expect(retry.kind).toBe("executed");
        expect(await count("k-fail")).toBe(1);
    });

    it("oversized response aborts BEFORE commit: no effect, no record", async () => {
        const executor = make();
        await expect(
            executor.execute(
                params(
                    "k-big",
                    async (s) => {
                        await addEffect("k-big", s);
                        return { status: 200, body: "x".repeat(2_000) };
                    },
                    { maxResponseBytes: 1_000 },
                ),
            ),
        ).rejects.toBeInstanceOf(IdempotencyResponseTooLargeError);
        expect(await count("k-big")).toBe(0);
        expect(await records("k-big")).toBe(0);
    });

    it("retention classes: standard 24 h, financial 72 h (provisional policy P3)", async () => {
        const now = new Date("2026-12-14T00:00:00.000Z");
        const executor = make({ now: () => now });
        await executor.execute(
            params("k-std", async (s) => (await addEffect("k-std", s), ok("a"))),
        );
        await executor.execute(
            params("k-fin", async (s) => (await addEffect("k-fin", s), ok("b")), {
                retentionClass: "financial",
            }),
        );
        const std = await IdempotencyModel.findOne({ key: "k-std" }).lean();
        const fin = await IdempotencyModel.findOne({ key: "k-fin" }).lean();
        expect(std!.expiresAt.getTime() - now.getTime()).toBe(24 * 3_600_000);
        expect(fin!.expiresAt.getTime() - now.getTime()).toBe(72 * 3_600_000);
        expect(retention_ms).toEqual({ standard: 24 * 3_600_000, financial: 72 * 3_600_000 });
    });
});

describe("concurrency (I5 — tested MongoDB scope only)", () => {
    it("20 concurrent same-key requests: exactly one effect, one executed, identical bodies", async () => {
        const executor = make({ waitBudgetMs: 10_000 });
        const gun = latch();
        let workRuns = 0;
        const all = Array.from({ length: 20 }, async () => {
            await gun.promise;
            return executor.execute(
                params("k-conc", async (s) => {
                    workRuns += 1;
                    await addEffect("k-conc", s);
                    return ok("r-conc");
                }),
            );
        });
        gun.resolve();
        const results = await Promise.all(all);
        expect(results.filter((r) => r.kind === "executed")).toHaveLength(1);
        expect(new Set(results.map((r) => r.response.body)).size).toBe(1);
        expect(await count("k-conc")).toBe(1);
        expect(await records("k-conc")).toBe(1);
        expect(workRuns, "work may re-run on a lost race but commits once").toBeGreaterThanOrEqual(
            1,
        );
    });

    it("in-flight same key returns a bounded retryable 409; a mismatch cannot be reported until the winner commits", async () => {
        const executor = make({
            waitBudgetMs: 150,
            sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
        });
        const inTx = latch();
        const release = latch();
        const winner = executor.execute(
            params("k-fl", async (s) => {
                await addEffect("k-fl", s);
                inTx.resolve();
                await release.promise;
                return ok("w");
            }),
        );
        await inTx.promise;

        const same = await executor
            .execute(params("k-fl", async () => ok("never")))
            .catch((e: unknown) => e);
        const different = await executor
            .execute(params("k-fl", async () => ok("never"), { fingerprintInput: { amount: 99 } }))
            .catch((e: unknown) => e);
        expect(same).toBeInstanceOf(IdempotencyInFlightError);
        expect((same as IdempotencyInFlightError).httpStatus).toBe(409);
        expect((same as IdempotencyInFlightError).retryAfterSeconds).toBeGreaterThanOrEqual(1);
        expect(
            different,
            "mismatch is NOT detectable in flight: the same retryable 409",
        ).toBeInstanceOf(IdempotencyInFlightError);

        release.resolve();
        await winner;
        await expect(
            executor.execute(
                params("k-fl", async () => ok("never"), { fingerprintInput: { amount: 99 } }),
            ),
        ).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
        const replay = await executor.execute(params("k-fl", async () => ok("never")));
        expect(replay.kind).toBe("replay");
        expect(await count("k-fl")).toBe(1);
    });

    it("different payload after commit: 422 and the work never runs", async () => {
        const executor = make();
        await executor.execute(params("k-mm", async (s) => (await addEffect("k-mm", s), ok("a"))));
        let runs = 0;
        await expect(
            executor.execute(
                params("k-mm", async () => ((runs += 1), ok("b")), {
                    fingerprintInput: { amount: 11 },
                }),
            ),
        ).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
        expect(runs).toBe(0);
        expect(await count("k-mm")).toBe(1);
    });

    it("the scope includes actor and operation: another actor/operation with the same key executes separately", async () => {
        const executor = make();
        const run = (s: IdempotencyScope, id: string) =>
            executor.execute({
                ...params(
                    s.key,
                    async (sess) => (
                        await effects().insertOne({ key: s.key, id }, { session: sess }),
                        ok(id)
                    ),
                ),
                scope: s,
            });
        await run(scope("same"), "a");
        await run(scope("same", { actorId: "a2" }), "b");
        await run(scope("same", { operationId: "r1.other" }), "c");
        expect(await count("same")).toBe(3);
        expect(await records("same")).toBe(3);
    });
});

describe("transient faults and ambiguous commit outcomes (I4)", () => {
    it("a transient error inside the transaction re-runs the work; one effect commits", async () => {
        const executor = make({ waitBudgetMs: 5_000 });
        let runs = 0;
        const out = await executor.execute(
            params("k-tr", async (s) => {
                runs += 1;
                await addEffect("k-tr", s);
                if (runs === 1) throw transientError("TransientTransactionError");
                return ok("r");
            }),
        );
        expect(out.kind).toBe("executed");
        expect(runs).toBe(2);
        expect(await count("k-tr")).toBe(1);
        expect(await records("k-tr")).toBe(1);
    });

    it("AMBIGUOUS commit that DID commit: resolved by majority receipt lookup, never re-executed", async () => {
        const events: string[] = [];
        const lostAck: TransactionRunner = async (fn) => {
            await transactionOnce(fn); // the transaction really commits...
            throw transientError("UnknownTransactionCommitResult"); // ...but the caller never learns it
        };
        let runs = 0;
        const executor = make({ runTransaction: lostAck, observer: (e) => events.push(e.type) });
        const out = await executor.execute(
            params("k-amb1", async (s) => {
                runs += 1;
                await addEffect("k-amb1", s);
                return ok("r-amb");
            }),
        );
        expect(out.kind).toBe("executed");
        expect(out.recoveredAfterAmbiguousCommit).toBe(true);
        expect(runs, "work must not run a second time").toBe(1);
        expect(await count("k-amb1")).toBe(1);
        expect(events).toContain("ambiguous_commit_recovered");
        const retry = await make().execute(params("k-amb1", async () => ok("never")));
        expect(retry.kind).toBe("replay");
        expect(retry.response.body).toBe(out.response.body);
    });

    it("AMBIGUOUS commit that did NOT commit: receipt absent → safe re-execution, still one effect", async () => {
        let attempts = 0;
        const lostRequest: TransactionRunner = async (fn) => {
            attempts += 1;
            if (attempts === 1) {
                // the work happens, the transaction is rolled back, and the caller sees an unknown result
                await expect(
                    transactionOnce(async (s) => {
                        await fn(s);
                        throw new Error("rollback");
                    }),
                ).rejects.toThrow("rollback");
                throw transientError("UnknownTransactionCommitResult");
            }
            return transactionOnce(fn);
        };
        const executor = make({ runTransaction: lostRequest, waitBudgetMs: 5_000 });
        const out = await executor.execute(
            params("k-amb2", async (s) => (await addEffect("k-amb2", s), ok("r"))),
        );
        expect(out.kind).toBe("executed");
        expect(out.recoveredAfterAmbiguousCommit).not.toBe(true);
        expect(attempts).toBe(2);
        expect(await count("k-amb2")).toBe(1);
        expect(await records("k-amb2")).toBe(1);
    });

    it("persistent infrastructure faults end in a bounded retryable 503 with no effect", async () => {
        const alwaysDown: TransactionRunner = async () => {
            throw transientError("TransientTransactionError");
        };
        let now = 0;
        const executor = make({
            runTransaction: alwaysDown,
            waitBudgetMs: 1_000,
            clock: () => now,
            sleep: async (ms) => {
                now += ms;
            },
        });
        const err = await executor
            .execute(params("k-down", async (s) => (await addEffect("k-down", s), ok("r"))))
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(IdempotencyUnavailableError);
        expect((err as IdempotencyUnavailableError).httpStatus).toBe(503);
        expect((err as IdempotencyUnavailableError).retryAfterSeconds).toBeGreaterThanOrEqual(1);
        expect(await count("k-down")).toBe(0);
        expect(await records("k-down")).toBe(0);
    });

    it("client disconnect/timeout are not inputs: an execution whose caller vanished still commits and is replayable", async () => {
        const executor = make();
        const holding = latch();
        const release = latch();
        const abandoned = executor.execute(
            params("k-gone", async (s) => {
                holding.resolve();
                await release.promise; // the caller "went away" here; nothing tells the executor
                await addEffect("k-gone", s);
                return ok("r-gone");
            }),
        );
        await holding.promise;
        release.resolve();
        await abandoned;
        const retry = await executor.execute(params("k-gone", async () => ok("never")));
        expect(retry.kind).toBe("replay");
        expect(await count("k-gone")).toBe(1);
    });
});

describe("expiry and permanent business uniqueness (INV-6)", () => {
    const releaseOnce =
        (businessKey: string) =>
        async (s: mongoose.mongo.ClientSession): Promise<IdempotentResponse> => {
            // domain guard: permanent identity, derived from the business intent — NOT from the idempotency key
            const existing = await ledger().findOne({ businessKey }, { session: s });
            if (existing) return ok(String(existing._id));
            const inserted = await ledger().insertOne(
                { businessKey, at: new Date() },
                { session: s },
            );
            return ok(String(inserted.insertedId));
        };

    it("after the record expires the same key is a new request, and the ledger guard still prevents a second effect", async () => {
        let now = new Date("2026-12-14T00:00:00Z");
        const executor = make({ now: () => now });
        const first = await executor.execute(
            params("k-exp", releaseOnce("release:M-1"), { retentionClass: "financial" }),
        );
        now = new Date(now.getTime() + retention_ms.financial + 1_000); // 72 h + 1 s later
        const second = await executor.execute(
            params("k-exp", releaseOnce("release:M-1"), { retentionClass: "financial" }),
        );
        expect(second.kind, "expired ⇒ treated as a new request").toBe("executed");
        expect(second.response.body, "same ledger entity returned").toBe(first.response.body);
        expect(await ledger().countDocuments({ businessKey: "release:M-1" })).toBe(1);
        expect(await records("k-exp"), "one record per scope (replaced, not duplicated)").toBe(1);
    });

    it("two DIFFERENT keys for the same business intent, concurrently: one ledger entry", async () => {
        const executor = make({ waitBudgetMs: 10_000 });
        const gun = latch();
        const run = async (key: string) => {
            await gun.promise;
            return executor.execute(
                params(key, releaseOnce("release:M-2"), { retentionClass: "financial" }),
            );
        };
        const both = [run("kA"), run("kB")];
        gun.resolve();
        const [a, b] = await Promise.all(both);
        expect(a!.response.body).toBe(b!.response.body);
        expect(await ledger().countDocuments({ businessKey: "release:M-2" })).toBe(1);
    });

    it("the unique business index itself rejects a duplicate even if the guard were bypassed", async () => {
        await ledger().insertOne({ businessKey: "payout:P-1" });
        await expect(ledger().insertOne({ businessKey: "payout:P-1" })).rejects.toBeInstanceOf(
            mongoose.mongo.MongoServerError,
        );
    });

    it("racing takeover of an EXPIRED record: one winner, losers replay, one effect (fenced by claimId)", async () => {
        let now = new Date("2026-12-14T00:00:00Z");
        const executor = make({ now: () => now, waitBudgetMs: 10_000 });
        await executor.execute(
            params("k-race", async (s) => (await addEffect("k-race", s), ok("old"))),
        );
        now = new Date(now.getTime() + retention_ms.standard + 1_000);
        const gun = latch();
        const run = async () => {
            await gun.promise;
            return executor.execute(
                params("k-race", async (s) => (await addEffect("k-race", s), ok("new"))),
            );
        };
        const all = [run(), run(), run(), run()];
        gun.resolve();
        const results = await Promise.all(all);
        expect(results.filter((r) => r.kind === "executed")).toHaveLength(1);
        expect(await count("k-race")).toBe(2); // one original + exactly one takeover execution
        expect(await records("k-race")).toBe(1);
        const doc = await IdempotencyModel.findOne({ key: "k-race" }).lean();
        expect(doc?.responseBody).toContain("new");
    });
});

describe("fingerprint versioning (I6)", () => {
    it("a record written under an unknown fingerprint version is never compared or replayed", async () => {
        const executor = make();
        await executor.execute(params("k-fv", async (s) => (await addEffect("k-fv", s), ok("a"))));
        await IdempotencyModel.updateOne({ key: "k-fv" }, { $set: { fpVersion: 999 } });
        await expect(executor.execute(params("k-fv", async () => ok("b")))).rejects.toBeInstanceOf(
            InternalServerError,
        );
        expect(await count("k-fv")).toBe(1);
    });

    it("a legacy v1 record (no fpVersion) is not replayed by the v2 executor", async () => {
        const executor = make();
        await IdempotencyModel.create({
            ...scope("k-legacy"),
            payloadHash: "x",
            status: "completed",
            responseStatus: 200,
            responseBody: "{}",
            expiresAt: new Date(Date.now() + 3_600_000),
        });
        await expect(
            executor.execute(params("k-legacy", async () => ok("b"))),
        ).rejects.toMatchObject({
            httpStatus: 409,
        });
    });
});
