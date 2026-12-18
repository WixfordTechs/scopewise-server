/**
 * T4 SPIKE helper (not a test; vitest only collects *.db.test.ts).
 *
 * Opens a transaction with the project's transaction options, writes one "effect" document and one
 * "idempotency record" inside it, reports its session id, then waits forever WITHOUT committing so the
 * parent can SIGKILL it. This models a process crash before commit.
 */
const mongoose = require("mongoose");

const { MongoClient } = mongoose.mongo;
const [uri, dbName, key] = [process.env.T4_URI, process.env.T4_DB, process.env.T4_KEY];

(async () => {
    const client = await MongoClient.connect(uri);
    const db = client.db(dbName);
    const session = client.startSession();
    session.startTransaction({
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority" },
    });
    await db.collection("t4_effects").insertOne({ key, note: "child-effect" }, { session });
    await db
        .collection("t4_idempotency")
        // same scope tuple as the parent's retry, so the unique index really collides
        .insertOne(
            { actor: "staff:1", operation: "op.test", key, fingerprint: "f", by: "child" },
            { session },
        );
    // The session id lets the parent abort this orphaned transaction deterministically later.
    process.stdout.write(`READY ${session.id.id.toString("hex")}\n`);
    setInterval(() => {}, 1 << 30);
})().catch((err) => {
    process.stderr.write(String(err && err.stack ? err.stack : err));
    process.exit(2);
});
