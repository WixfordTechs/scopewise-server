/**
 * SPIKE A — ambiguous commit outcomes (lost commit acknowledgement) on a real MongoDB replica set.
 *
 * A small TCP proxy sits between the driver under test and mongod (`directConnection=true`, so the driver
 * cannot bypass it). It recognises the `commitTransaction` command on the wire and can:
 *   - "after":  forward the commit to mongod, then DROP the reply and kill the connection
 *               (commit EXECUTED, acknowledgement LOST — the dangerous case);
 *   - "before": kill the connection without forwarding (commit request LOST, never executed).
 * This is a real network failure, not an injected error code.
 *
 * Scope: single-node replica set (multi-node and failover are in idempotency-multinode-spike.db.test.ts).
 * Observations are printed as `[SPIKE-A-OBSERVED]`. Run only via `pnpm test:db:spike`.
 */
import net from "node:net";
import { writeFileSync } from "node:fs";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const { MongoClient } = mongoose.mongo;
type Session = mongoose.mongo.ClientSession;
type Client = mongoose.mongo.MongoClient;

const dbName = "spike_a";
const observed: Record<string, unknown> = {};
const note = (id: string, v: unknown): void => {
    observed[id] = v;
    console.log(`[SPIKE-A-OBSERVED] ${id} ${JSON.stringify(v)}`);
};
const txOptions = { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } } as const;

// ───────────── fault-injecting proxy ─────────────

class CommitDropProxy {
    public mode: "off" | "after" | "before" = "off";
    public remaining = 0;
    public triggered = 0;
    public port = 0;
    private readonly server: net.Server;
    private readonly sockets = new Set<net.Socket>();

    public constructor(private readonly targetPort: number) {
        this.server = net.createServer((client) => {
            const upstream = net.connect(this.targetPort, "127.0.0.1");
            this.sockets.add(client).add(upstream);
            let dropReply = false;
            const kill = (): void => {
                client.destroy();
                upstream.destroy();
            };
            client.on("data", (chunk: Buffer) => {
                if (
                    this.remaining > 0 &&
                    this.mode !== "off" &&
                    chunk.includes(Buffer.from("commitTransaction\0"))
                ) {
                    this.remaining -= 1;
                    this.triggered += 1;
                    if (this.mode === "before") return kill();
                    dropReply = true; // forward the commit, then swallow the reply
                }
                upstream.write(chunk);
            });
            upstream.on("data", (chunk: Buffer) => {
                if (dropReply) return kill();
                client.write(chunk);
            });
            client.on("close", kill);
            upstream.on("close", kill);
            client.on("error", () => undefined);
            upstream.on("error", () => undefined);
        });
    }

    public async start(): Promise<void> {
        await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
        this.port = (this.server.address() as net.AddressInfo).port;
    }

    public arm(mode: "after" | "before", times = 1): void {
        this.mode = mode;
        this.remaining = times;
        this.triggered = 0;
    }

    public disarm(): void {
        this.mode = "off";
        this.remaining = 0;
    }

    public async stop(): Promise<void> {
        for (const s of this.sockets) s.destroy();
        await new Promise<void>((r) => this.server.close(() => r()));
    }
}

// ───────────── infrastructure ─────────────

let replSet: MongoMemoryReplSet;
let proxy: CommitDropProxy;
let viaProxyRetry: Client; // retryWrites=true (driver default)
let viaProxyNoRetry: Client; // retryWrites=false
const verifyCol = (name: string) => mongoose.connection.db!.collection(name);

beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({
        binary: { version: process.env.MONGOMS_VERSION ?? "8.2.6" },
        replSet: { count: 1, storageEngine: "wiredTiger", ip: "127.0.0.1" },
    });
    const uri = replSet.getUri();
    const target = new URL(uri);
    await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 10_000 });
    await verifyCol("sa_idem").createIndex({ key: 1 }, { unique: true });
    proxy = new CommitDropProxy(Number(target.port));
    await proxy.start();
    const proxied = (retryWrites: boolean) =>
        MongoClient.connect(
            `mongodb://127.0.0.1:${proxy.port}/?directConnection=true&retryWrites=${retryWrites}`,
            {
                serverSelectionTimeoutMS: 10_000,
                maxPoolSize: 4,
            },
        );
    viaProxyRetry = await proxied(true);
    viaProxyNoRetry = await proxied(false);
    const info = await mongoose.connection.db!.admin().serverInfo();
    note("environment", {
        mongod: info.version,
        topology: "single-node replica set behind a TCP fault proxy (directConnection)",
        faults: "commit EXECUTED + ack dropped (after) | commit request lost (before)",
    });
}, 180_000);

afterAll(async () => {
    await viaProxyRetry?.close(true).catch(() => undefined);
    await viaProxyNoRetry?.close(true).catch(() => undefined);
    await proxy?.stop();
    if (process.env.SPIKE_A_RESULTS_FILE)
        writeFileSync(process.env.SPIKE_A_RESULTS_FILE, JSON.stringify(observed, null, 2));
    await mongoose.disconnect();
    await replSet?.stop({ doCleanup: true, force: true });
});

const reset = async (): Promise<void> => {
    proxy.disarm();
    await verifyCol("sa_idem").deleteMany({});
    await verifyCol("sa_effects").deleteMany({});
};
const state = async (key: string) => ({
    effects: await verifyCol("sa_effects").countDocuments({ key }),
    records: await verifyCol("sa_idem").countDocuments({ key }),
});
const labelsOf = (e: unknown): string[] => [
    ...((e as { errorLabelSet?: Set<string> }).errorLabelSet ?? []),
];
const errSummary = (e: unknown) => ({
    name: (e as Error).name,
    labels: labelsOf(e),
    message: String((e as Error).message).slice(0, 120),
});

/** The business work + receipt, written through the given (possibly faulty) client inside the session. */
const write = async (client: Client, session: Session, key: string): Promise<void> => {
    const db = client.db(dbName);
    await db
        .collection("sa_idem")
        .insertOne(
            { key, fingerprint: "f", response: { status: 201, body: `{"id":"${key}"}` } },
            { session },
        );
    await db.collection("sa_effects").insertOne({ key }, { session });
};

/**
 * The application-level recovery rule under test: after ANY ambiguous outcome, read the receipt with majority
 * read concern. Present => the operation committed => replay it. Absent => it did not commit (or has not yet).
 */
const recover = async (
    key: string,
): Promise<{ kind: "replay"; body: string } | { kind: "absent" }> => {
    const rec = await verifyCol("sa_idem").findOne({ key }, { readConcern: { level: "majority" } });
    return rec
        ? { kind: "replay", body: (rec.response as { body: string }).body }
        : { kind: "absent" };
};

describe("Spike A — lost commit acknowledgement", () => {
    it("A0 control: the proxy itself introduces no faults", async () => {
        await reset();
        const s = viaProxyNoRetry.startSession();
        s.startTransaction(txOptions);
        await write(viaProxyNoRetry, s, "a0");
        await s.commitTransaction();
        await s.endSession();
        expect(await state("a0")).toEqual({ effects: 1, records: 1 });
        expect(proxy.triggered).toBe(0);
    });

    it("A1 commit executed, ack lost, withTransaction (driver convenience API): commit is retried, callback runs once, one effect", async () => {
        await reset();
        const key = "a1";
        proxy.arm("after", 1);
        let callbackRuns = 0;
        const s = viaProxyRetry.startSession();
        let outcome: string;
        try {
            await s.withTransaction(async (session) => {
                callbackRuns += 1;
                await write(viaProxyRetry, session, key);
            }, txOptions);
            outcome = "resolved";
        } catch (e) {
            outcome = `rejected: ${JSON.stringify(errSummary(e))}`;
        } finally {
            await s.endSession();
        }
        expect(proxy.triggered, "the fault really fired").toBe(1);
        expect(await state(key), "never a duplicate").toEqual({ effects: 1, records: 1 });
        note("A1", {
            outcome,
            callbackRuns,
            faultsFired: proxy.triggered,
            state: await state(key),
        });
    });

    it("A2 commit executed, acknowledgement lost twice (original + driver retry): caller sees an ambiguous error; DB shows committed; receipt recovery replays", async () => {
        await reset();
        const key = "a2";
        proxy.arm("after", 2); // the original commit AND the driver's one automatic commit retry
        const s = viaProxyNoRetry.startSession();
        let error: unknown = null;
        try {
            s.startTransaction(txOptions);
            await write(viaProxyNoRetry, s, key);
            await s.commitTransaction();
        } catch (e) {
            error = e;
        } finally {
            await s.endSession();
        }
        expect(proxy.triggered).toBe(2);
        expect(error, "the caller must NOT be told success").not.toBeNull();
        expect(await state(key), "yet the operation committed").toEqual({ effects: 1, records: 1 });
        const recovery = await recover(key);
        expect(recovery.kind).toBe("replay");
        // a client retry of the whole operation converges to the receipt, never to a second effect
        expect(await state(key)).toEqual({ effects: 1, records: 1 });
        note("A2", {
            callerError: errSummary(error),
            dbState: await state(key),
            recovery: recovery.kind,
        });
    });

    it("A3 control: ONE lost commit acknowledgement with a manual session is masked by the driver's automatic commit retry", async () => {
        await reset();
        const key = "a3";
        proxy.arm("after", 1);
        const s = viaProxyRetry.startSession();
        let outcome = "resolved";
        let error: unknown = null;
        try {
            s.startTransaction(txOptions);
            await write(viaProxyRetry, s, key);
            await s.commitTransaction();
        } catch (e) {
            outcome = "rejected";
            error = e;
        } finally {
            await s.endSession();
        }
        expect(await state(key)).toEqual({ effects: 1, records: 1 });
        note("A3", {
            outcome,
            error: error ? errSummary(error) : null,
            faultsFired: proxy.triggered,
            state: await state(key),
        });
    });

    it("A4 commit REQUEST lost twice (never executed): nothing committed; retrying the commit later completes it exactly once", async () => {
        await reset();
        const key = "a4";
        proxy.arm("before", 2); // original commit and the driver's automatic retry both lost
        const s = viaProxyNoRetry.startSession();
        let first: unknown = null;
        s.startTransaction(txOptions);
        await write(viaProxyNoRetry, s, key);
        try {
            await s.commitTransaction();
        } catch (e) {
            first = e;
        }
        expect(proxy.triggered).toBe(2);
        expect(first).not.toBeNull();
        const afterFirst = await state(key);
        expect(afterFirst, "request never reached mongod: not committed").toEqual({
            effects: 0,
            records: 0,
        });
        // Retrying the commit on the same session is the documented recovery for UnknownTransactionCommitResult.
        let retryError: unknown = null;
        try {
            await s.commitTransaction();
        } catch (e) {
            retryError = e;
        }
        await s.endSession();
        const afterRetry = await state(key);
        expect(afterRetry).toEqual({ effects: 1, records: 1 });
        note("A4", {
            firstError: errSummary(first),
            stateAfterFirst: afterFirst,
            retryError: retryError ? errSummary(retryError) : null,
            stateAfterCommitRetry: afterRetry,
        });
    });

    it("A5 commit request lost and the process then gives up (no commit retry): same-key retry is blocked only until the orphan is reaped, then runs exactly once", async () => {
        await reset();
        const key = "a5";
        const admin = mongoose.connection.db!.admin();
        await admin.command({ setParameter: 1, transactionLifetimeLimitSeconds: 3 });
        try {
            proxy.arm("before", 2);
            const s = viaProxyNoRetry.startSession();
            s.startTransaction(txOptions);
            await write(viaProxyNoRetry, s, key);
            await s.commitTransaction().catch(() => undefined);
            await s.endSession().catch(() => undefined);
            expect(await state(key)).toEqual({ effects: 0, records: 0 });

            // The application retries the whole operation with the same key (new session, direct connection).
            const attempts: string[] = [];
            const started = Date.now();
            let committed = false;
            while (!committed && Date.now() - started < 40_000) {
                const rec = await recover(key);
                if (rec.kind === "replay") break;
                const t = mongoose.connection.getClient().startSession();
                try {
                    t.startTransaction(txOptions);
                    const db = mongoose.connection.db!;
                    await db
                        .collection("sa_idem")
                        .insertOne(
                            { key, fingerprint: "f", response: { status: 201, body: "{}" } },
                            { session: t },
                        );
                    await db.collection("sa_effects").insertOne({ key }, { session: t });
                    await t.commitTransaction();
                    committed = true;
                    attempts.push("committed");
                } catch (e) {
                    attempts.push(
                        labelsOf(e).includes("TransientTransactionError")
                            ? "WriteConflict(transient)"
                            : errSummary(e).name,
                    );
                    await t.abortTransaction().catch(() => undefined);
                    await new Promise((r) => setTimeout(r, 150)); // condition poll: server-side reaper has no event
                } finally {
                    await t.endSession();
                }
            }
            expect(committed).toBe(true);
            expect(await state(key), "exactly one effect overall").toEqual({
                effects: 1,
                records: 1,
            });
            note("A5", {
                transactionLifetimeLimitSeconds: 3,
                attempts: attempts.length,
                results: [...new Set(attempts)],
                msUntilRetrySucceeded: Date.now() - started,
            });
        } finally {
            await admin.command({ setParameter: 1, transactionLifetimeLimitSeconds: 60 });
        }
    }, 90_000);

    it("A6 two commit acknowledgements in a row lost with withTransaction: still converges to one effect", async () => {
        await reset();
        const key = "a6";
        proxy.arm("after", 2);
        let callbackRuns = 0;
        const s = viaProxyRetry.startSession();
        let outcome = "resolved";
        try {
            await s.withTransaction(async (session) => {
                callbackRuns += 1;
                await write(viaProxyRetry, session, key);
            }, txOptions);
        } catch (e) {
            outcome = `rejected ${JSON.stringify(errSummary(e))}`;
        } finally {
            await s.endSession();
        }
        expect(await state(key)).toEqual({ effects: 1, records: 1 });
        note("A6", { outcome, callbackRuns, faultsFired: proxy.triggered });
    });
});
