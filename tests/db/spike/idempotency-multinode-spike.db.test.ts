/**
 * SPIKE A (multi-node part) — same-key idempotency across a real PRIMARY STEP-DOWN on a 3-member replica set.
 * Kept separate from the single-node evidence on purpose. Run only via `pnpm test:db:spike`.
 *
 * Scenario: K keys, each attempted D times concurrently (duplicates). After a barrier (N executions have
 * entered their transactions) the primary is told to step down while the rest are in flight. Executors use
 * the proposed bounded loop (own retry, majority read for the receipt, commit-retry on unknown results).
 * Asserted with majority reads on the final primary: every key has exactly one effect and one receipt, and
 * every execution that reported success refers to a committed receipt.
 *
 * NOT covered (remains UNVERIFIED): rollback of an UNacknowledged commit, partitions without step-down,
 * delayed/lagging secondaries under read preference != primary, sharding, and storage faults.
 */
import { writeFileSync } from "node:fs";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const note = (id: string, v: unknown): void => {
    observed[id] = v;
    console.log(`[SPIKE-A-MULTINODE-OBSERVED] ${id} ${JSON.stringify(v)}`);
};
const observed: Record<string, unknown> = {};
const txOptions = { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } } as const;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let replSet: MongoMemoryReplSet;
const col = (n: string) => mongoose.connection.db!.collection(n);

beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({
        binary: { version: process.env.MONGOMS_VERSION ?? "8.2.6" },
        replSet: { count: 3, storageEngine: "wiredTiger", ip: "127.0.0.1" },
    });
    await mongoose.connect(replSet.getUri(), {
        dbName: "spike_mn",
        serverSelectionTimeoutMS: 30_000,
    });
    await col("mn_idem").createIndex({ key: 1 }, { unique: true });
    const hello = (await mongoose.connection.db!.admin().command({ hello: 1 })) as {
        hosts: string[];
        setName: string;
    };
    note("environment", {
        members: hello.hosts.length,
        replSet: hello.setName,
        writeConcern: "majority",
        readConcern: "majority/snapshot",
    });
}, 240_000);

afterAll(async () => {
    if (process.env.SPIKE_A_MULTINODE_RESULTS_FILE) {
        writeFileSync(
            process.env.SPIKE_A_MULTINODE_RESULTS_FILE,
            JSON.stringify(observed, null, 2),
        );
    }
    await mongoose.disconnect();
    await replSet?.stop({ doCleanup: true, force: true });
});

const errorKinds = new Map<string, number>();
type Result = { kind: "executed" | "replay"; ms: number; attempts: number; ambiguous: number };

const executeOnce = async (key: string, onTxEntered: () => Promise<void>): Promise<Result> => {
    const t0 = Date.now();
    let attempts = 0;
    let ambiguous = 0;
    const deadline = t0 + 60_000;
    for (;;) {
        if (Date.now() > deadline) throw new Error(`executor budget exhausted for ${key}`);
        try {
            const rec = await col("mn_idem").findOne(
                { key },
                { readConcern: { level: "majority" } },
            );
            if (rec) return { kind: "replay", ms: Date.now() - t0, attempts, ambiguous };
            attempts += 1;
            const session = mongoose.connection.getClient().startSession();
            try {
                session.startTransaction(txOptions);
                await col("mn_idem").insertOne({ key, response: { status: 201 } }, { session });
                await onTxEntered(); // barrier: lets the test fail the primary while transactions are open
                await col("mn_effects").insertOne({ key }, { session });
                for (let c = 0; ; c += 1) {
                    try {
                        await session.commitTransaction();
                        break;
                    } catch (e) {
                        const labels = (e as { errorLabelSet?: Set<string> }).errorLabelSet;
                        if (labels?.has("UnknownTransactionCommitResult") && c < 20) {
                            ambiguous += 1;
                            await sleep(100);
                            continue;
                        }
                        throw e;
                    }
                }
                return { kind: "executed", ms: Date.now() - t0, attempts, ambiguous };
            } finally {
                await session.abortTransaction().catch(() => undefined);
                await session.endSession().catch(() => undefined);
            }
        } catch (e) {
            const code = (e as { code?: number }).code;
            const kind = `${(e as Error).name}${(e as { codeName?: string }).codeName ? `/${(e as { codeName?: string }).codeName}` : ""}`;
            errorKinds.set(kind, (errorKinds.get(kind) ?? 0) + 1);
            if (code === 11000 || code === 112) {
                await sleep(10 + Math.floor(Math.random() * 20)); // duplicate/transient conflict: loop to the receipt lookup
                continue;
            }
            // any other driver/server error (not-primary, network, server selection during election): back off and retry
            await sleep(100 + Math.floor(Math.random() * 100));
        }
    }
};

describe("Spike A (multi-node) — primary step-down during duplicate same-key requests", () => {
    it("MN1 K keys × D duplicates, primary steps down mid-flight: exactly one effect per key, every success has a receipt", async () => {
        const K = 20;
        const D = 3;
        const STEP_DOWN_AFTER_ENTERED = 15;
        let entered = 0;
        let stepDownIssued = false;
        let stepDownResult = "";
        const stepDownBarrier = (): Promise<void> => {
            entered += 1;
            if (entered >= STEP_DOWN_AFTER_ENTERED && !stepDownIssued) {
                stepDownIssued = true;
                // fire and forget: the connection to the old primary is closed by the step-down
                void mongoose.connection
                    .db!.admin()
                    .command({ replSetStepDown: 5, secondaryCatchUpPeriodSecs: 2, force: true })
                    .then(() => (stepDownResult = "returned"))
                    .catch(
                        (e: Error) => (stepDownResult = `closed/err: ${e.message.slice(0, 80)}`),
                    );
            }
            return Promise.resolve();
        };

        const gun = (() => {
            let resolve!: () => void;
            const promise = new Promise<void>((r) => (resolve = r));
            return { promise, resolve };
        })();
        const keys = Array.from({ length: K }, (_, i) => `mn-${i}`);
        const runs = keys.flatMap((key) =>
            Array.from({ length: D }, async () => {
                await gun.promise;
                return { key, result: await executeOnce(key, stepDownBarrier) };
            }),
        );
        gun.resolve();
        const results = await Promise.all(runs);

        // final state via majority reads on the (possibly new) primary
        const readMaj = { readConcern: { level: "majority" } } as const;
        const countMajority = async (name: string, key: string): Promise<number> =>
            (await col(name).find({ key }, readMaj).toArray()).length;
        const perKey = await Promise.all(
            keys.map(async (key) => ({
                key,
                effects: await countMajority("mn_effects", key),
                records: await countMajority("mn_idem", key),
            })),
        );
        const bad = perKey.filter((k) => k.effects !== 1 || k.records !== 1);
        expect(stepDownIssued, "the step-down really happened mid-flight").toBe(true);
        expect(bad, `keys with !=1 effect/receipt: ${JSON.stringify(bad)}`).toEqual([]);

        const executedPerKey = new Map<string, number>();
        for (const r of results)
            if (r.result.kind === "executed")
                executedPerKey.set(r.key, (executedPerKey.get(r.key) ?? 0) + 1);
        const multiExecuted = [...executedPerKey.entries()].filter(([, n]) => n > 1);
        expect(multiExecuted, "no key reports more than one successful first execution").toEqual(
            [],
        );
        const noOutcome = keys.filter((k) => !results.some((r) => r.key === k));
        expect(noOutcome).toEqual([]);

        const hello = (await mongoose.connection.db!.admin().command({ hello: 1 })) as {
            primary: string;
        };
        note("MN1", {
            keys: K,
            duplicatesPerKey: D,
            executions: results.length,
            stepDownIssuedAfterEntered: STEP_DOWN_AFTER_ENTERED,
            stepDownCommand: stepDownResult || "pending",
            primaryAfter: hello.primary,
            executed: results.filter((r) => r.result.kind === "executed").length,
            replays: results.filter((r) => r.result.kind === "replay").length,
            executionsWithAmbiguousCommit: results.filter((r) => r.result.ambiguous > 0).length,
            retriedExecutions: results.filter((r) => r.result.attempts > 1).length,
            maxMs: Math.max(...results.map((r) => r.result.ms)),
            finalPerKeyOk: perKey.length - bad.length,
            errorsSeenByExecutors: Object.fromEntries(errorKinds),
        });
    }, 180_000);
});
