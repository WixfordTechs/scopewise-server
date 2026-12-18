/**
 * SPIKE (investigation of T4-7): what exactly does mongod do with an open transaction whose client process
 * was SIGKILLed? Run only via `pnpm test:db:spike`. Observations are printed as [ORPHAN-OBSERVED].
 *
 * Questions answered with real mongod 8.x:
 *  Q1 does the orphan's uncommitted write still conflict with a same-key insert from another session?
 *  Q2 does the orphan block DDL (drop), and for how long (transactionLifetimeLimitSeconds lowered to 3 s)?
 *  Q3 what do serverStatus.transactions and $listSessions/$currentOp show over time?
 *  Q4 is the orphan's data ever visible?
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let replSet: MongoMemoryReplSet;
let uri = "";
const dbName = "orphan_spike";
const observed: Record<string, unknown> = {};
const note = (id: string, v: unknown): void => {
    observed[id] = v;
    console.log(`[ORPHAN-OBSERVED] ${id} ${JSON.stringify(v)}`);
};
const admin = () => mongoose.connection.db!.admin();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({
        binary: { version: process.env.MONGOMS_VERSION ?? "8.2.6" },
        replSet: { count: 1, storageEngine: "wiredTiger", ip: "127.0.0.1" },
    });
    uri = replSet.getUri();
    await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 10_000 });
}, 180_000);

afterAll(async () => {
    if (process.env.ORPHAN_RESULTS_FILE) {
        writeFileSync(process.env.ORPHAN_RESULTS_FILE, JSON.stringify(observed, null, 2));
    }
    await mongoose.disconnect();
    await replSet?.stop({ doCleanup: true, force: true });
});

describe("orphaned transaction after SIGKILL", () => {
    it("Q1–Q4", async () => {
        const LIFETIME = 3;
        await admin().command({ setParameter: 1, transactionLifetimeLimitSeconds: LIFETIME });
        const idem = mongoose.connection.db!.collection("o_idem");
        await idem.createIndex({ key: 1 }, { unique: true });
        const scratch = mongoose.connection.db!.collection("o_scratch");
        await scratch.insertOne({ a: 1 });

        const child = spawn(process.execPath, [path.resolve("tests/db/spike/t4-child.cjs")], {
            env: { PATH: process.env.PATH ?? "", T4_URI: uri, T4_DB: dbName, T4_KEY: "orphan" },
            stdio: ["ignore", "pipe", "pipe"],
        });
        // t4-child writes into t4_idempotency / t4_effects; give it a unique index too
        await mongoose.connection
            .db!.collection("t4_idempotency")
            .createIndex({ key: 1 }, { unique: true });
        let buf = "";
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("child never ready")), 30_000);
            child.stdout.on("data", (d: Buffer) => {
                buf += d.toString();
                if (buf.includes("READY")) {
                    clearTimeout(timer);
                    resolve();
                }
            });
        });
        const t0 = Date.now();
        await new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
            child.kill("SIGKILL");
        });

        const status = async () => {
            const st = (await admin().command({ serverStatus: 1 })) as {
                transactions: Record<string, number>;
            };
            return {
                open: st.transactions.currentOpen,
                active: st.transactions.currentActive,
                inactive: st.transactions.currentInactive,
                aborted: st.transactions.totalAborted,
                expired: st.transactions.totalAbortedExpired ?? undefined,
            };
        };
        note("Q3-immediately-after-kill", { ms: Date.now() - t0, ...(await status()) });

        // Q4 visibility
        const visible = await mongoose.connection
            .db!.collection("t4_effects")
            .countDocuments({ key: "orphan" });
        note("Q4-visible-docs", visible);

        // Q1: same-key insert from another session (own transaction)
        const client = mongoose.connection.getClient();
        const s = client.startSession();
        let q1: unknown;
        try {
            s.startTransaction({
                readConcern: { level: "snapshot" },
                writeConcern: { w: "majority" },
            });
            await mongoose.connection
                .db!.collection("t4_idempotency")
                .insertOne({ key: "orphan", by: "second" }, { session: s });
            await s.commitTransaction();
            q1 = "second session committed the same key";
        } catch (e) {
            q1 = {
                error: (e as Error).message.slice(0, 140),
                labels: [...((e as { errorLabelSet?: Set<string> }).errorLabelSet ?? [])],
            };
            await s.abortTransaction().catch(() => undefined);
        } finally {
            await s.endSession();
        }
        note("Q1-same-key-insert", q1);

        // Q2: does a drop of the orphan's collection block, and for how long?
        const dropStart = Date.now();
        let dropResult = "completed";
        await Promise.race([
            mongoose.connection
                .db!.collection("t4_effects")
                .drop()
                .catch((e: Error) => {
                    dropResult = `error: ${e.message.slice(0, 100)}`;
                }),
            sleep(30_000).then(() => {
                dropResult = "STILL BLOCKED after 30 s";
            }),
        ]);
        note("Q2-drop", {
            result: dropResult,
            ms: Date.now() - dropStart,
            lifetimeLimitSeconds: LIFETIME,
        });
        note("Q3-after-drop", await status());

        // Q3b: session listing
        const sessions = await mongoose.connection
            .db!.admin()
            .command({
                aggregate: 1,
                pipeline: [{ $listLocalSessions: { allUsers: true } }],
                cursor: {},
            })
            .then((r) => (r as { cursor: { firstBatch: unknown[] } }).cursor.firstBatch.length)
            .catch((e: Error) => `error ${e.message.slice(0, 80)}`);
        note("Q3-local-sessions", sessions);

        await admin().command({ setParameter: 1, transactionLifetimeLimitSeconds: 60 });
        expect(visible, "orphan data must never be visible").toBe(0);
    }, 120_000);
});
