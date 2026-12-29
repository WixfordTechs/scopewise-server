import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OutboxModel, type OutboxDoc } from "@shared/outbox/outbox.model.js";
import {
    OutboxHandlers,
    outboxService,
    outbox_claim_batch_max,
    outbox_max_attempts,
} from "@shared/outbox/outbox.service.js";
import { makeOutboxJob } from "@shared/outbox/outbox.worker.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Failure-injection coverage for the transactional outbox worker (M2-T07 reliability hardening):
 * lease recovery, stale-worker fencing, bounded batches, per-event timeout, shutdown/abort handling,
 * retry ceiling terminality and at-least-once redelivery with idempotent internal side effects.
 */

let cleanup: () => Promise<void>;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("outbox-reliability");
    await OutboxModel.init();
});

afterAll(async () => {
    await cleanup();
});

beforeEach(async () => {
    await OutboxModel.deleteMany({}).exec();
});

const enqueue = (type: string, index: number) =>
    outboxService.enqueue({
        aggregateType: "test",
        aggregateId: `agg-${index}`,
        type,
        payload: { index },
        dedupeKey: `${type}-${index}`,
    });

const runTick = async (
    handlers: OutboxHandlers,
    options: Parameters<typeof makeOutboxJob>[2] = {},
    signal: AbortSignal = new AbortController().signal,
) => {
    await makeOutboxJob(1_000, handlers, options).run({ signal, attempt: 1 });
};

describe("outbox worker reliability (failure injection)", () => {
    it("recovers a lease after a worker crashes immediately after claiming", async () => {
        const doc = await enqueue("test.crash-after-claim", 1);
        const [claimed] = await outboxService.claimBatch("crashed-worker", 10);
        expect(claimed?.eventId).toBe(doc.eventId);
        await OutboxModel.updateOne(
            { _id: doc._id },
            { $set: { claimedAt: new Date(Date.now() - 11 * 60_000) } },
        );

        const handlers = new OutboxHandlers();
        const seen: string[] = [];
        handlers.register("test.crash-after-claim", async (row) => {
            seen.push(row.eventId);
        });

        await runTick(handlers);
        await runTick(handlers);
        expect(seen).toEqual([doc.eventId]);
        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("delivered");
        expect(stored?.attempts).toBe(1);
    });

    it("redelivers after a crash after side effect but before acknowledgement without duplicating the internal side effect", async () => {
        const doc = await enqueue("test.crash-after-effect", 1);
        const effects = new Set<string>();
        const idempotentHandler = async (row: OutboxDoc) => {
            // Internal side effect keyed by stable eventId (the handler contract).
            effects.add(row.eventId);
        };

        // First worker claims, performs the side effect, then "crashes" before markDelivered.
        const [claimed] = await outboxService.claimBatch("crashed-worker", 10);
        expect(claimed?.eventId).toBe(doc.eventId);
        await idempotentHandler(claimed!);
        await OutboxModel.updateOne(
            { _id: doc._id },
            { $set: { claimedAt: new Date(Date.now() - 11 * 60_000) } },
        );

        const handlers = new OutboxHandlers();
        handlers.register("test.crash-after-effect", idempotentHandler);
        await runTick(handlers);
        await runTick(handlers);

        // At-least-once delivery ran the handler again; the idempotent side effect stayed once.
        expect(effects.size).toBe(1);
        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("delivered");
        expect(stored?.attempts).toBe(1);
    });

    it("fences a stale worker from acknowledging or overwriting a newer lease", async () => {
        const doc = await enqueue("test.stale-ack", 1);
        const [oldClaim] = await outboxService.claimBatch("worker-old", 10);
        expect(oldClaim?.eventId).toBe(doc.eventId);

        // Lease expires and is recovered, then another worker claims it.
        await OutboxModel.updateOne(
            { _id: doc._id },
            { $set: { claimedAt: new Date(Date.now() - 11 * 60_000) } },
        );
        expect((await outboxService.releaseStuck(new Date())).released).toBe(1);
        const [newClaim] = await outboxService.claimBatch("worker-new", 10);
        expect(newClaim?.eventId).toBe(doc.eventId);

        // Old worker wakes up and tries to acknowledge/fail: both are rejected and leave the new lease intact.
        expect(await outboxService.markDelivered(doc._id.toString(), "worker-old")).toBe(false);
        expect(await outboxService.markFailed(oldClaim!, "late boom", new Date())).toBe(
            "superseded",
        );
        let stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("processing");
        expect(stored?.claimedBy).toBe("worker-new");
        expect(stored?.attempts).toBe(1);

        expect(await outboxService.markDelivered(doc._id.toString(), "worker-new")).toBe(true);
        stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("delivered");
        expect(stored?.claimedBy).toBeUndefined();
    });

    it("lets exactly one of two workers claim a single event", async () => {
        const doc = await enqueue("test.single-claim", 1);
        const [a, b] = await Promise.all([
            outboxService.claimBatch("worker-a", 10),
            outboxService.claimBatch("worker-b", 10),
        ]);
        const all = [...a, ...b];
        expect(all).toHaveLength(1);
        expect(all[0]?.eventId).toBe(doc.eventId);
        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("processing");
        expect(["worker-a", "worker-b"]).toContain(stored?.claimedBy);
    });

    it("clamps oversized claim requests to the hard batch ceiling", async () => {
        const total = outbox_claim_batch_max + 5;
        await OutboxModel.insertMany(
            Array.from({ length: total }, (_, index) => ({
                eventId: `clamp-${index}`,
                aggregateType: "test",
                aggregateId: `clamp-${index}`,
                type: "test.clamp",
                payload: {},
                status: "pending",
                attempts: 0,
                nextAttemptAt: new Date(0),
            })),
        );
        expect(await outboxService.claimBatch("worker-zero", 0)).toEqual([]);
        expect(await outboxService.claimBatch("worker-nan", Number.NaN)).toEqual([]);
        const claimed = await outboxService.claimBatch("worker-huge", 10_000);
        expect(claimed).toHaveLength(outbox_claim_batch_max);
        expect(await OutboxModel.countDocuments({ status: "pending" })).toBe(5);
    });

    it("processes a large backlog in strict worker batches across ticks", async () => {
        for (let index = 0; index < 45; index += 1) {
            await enqueue("test.backlog", index);
        }
        const handlers = new OutboxHandlers();
        let handled = 0;
        handlers.register("test.backlog", async () => {
            handled += 1;
        });

        await runTick(handlers, { batchSize: 20 });
        expect(handled).toBe(20);
        expect(await OutboxModel.countDocuments({ status: "pending" })).toBe(25);

        await runTick(handlers, { batchSize: 20 });
        expect(handled).toBe(40);
        expect(await OutboxModel.countDocuments({ status: "pending" })).toBe(5);

        await runTick(handlers, { batchSize: 20 });
        expect(handled).toBe(45);
        expect(await OutboxModel.countDocuments({ status: "delivered" })).toBe(45);
    });

    it("times out one slow handler and continues with the next event", async () => {
        await enqueue("test.slow", 1);
        await enqueue("test.fast", 2);
        const handlers = new OutboxHandlers();
        let slowAborted = false;
        handlers.register("test.slow", async (_row, context) => {
            await new Promise<void>(() => {
                context?.signal.addEventListener(
                    "abort",
                    () => {
                        slowAborted = true;
                    },
                    { once: true },
                );
            });
        });
        let fastDelivered = false;
        handlers.register("test.fast", async () => {
            fastDelivered = true;
        });

        await runTick(handlers, { timeoutMs: 40 });

        expect(slowAborted).toBe(true);
        expect(fastDelivered).toBe(true);
        const slow = await OutboxModel.findOne({ type: "test.slow" }).exec();
        expect(slow?.status).toBe("pending");
        expect(slow?.attempts).toBe(1);
        expect(slow?.lastError).toMatch(/timed out/);
        const fast = await OutboxModel.findOne({ type: "test.fast" }).exec();
        expect(fast?.status).toBe("delivered");
    });

    it("releases an in-flight claim without consuming an attempt when shutdown aborts the delivery", async () => {
        const doc = await enqueue("test.shutdown", 1);
        const handlers = new OutboxHandlers();
        let startedResolve: (() => void) | undefined;
        const started = new Promise<void>((resolve) => {
            startedResolve = resolve;
        });
        let observedSignal: AbortSignal | undefined;
        handlers.register("test.shutdown", async (_row, context) => {
            observedSignal = context?.signal;
            startedResolve?.();
            // Ignore the signal forever: the worker's abort race must still return and release the lease.
            await new Promise<void>(() => undefined);
        });

        const controller = new AbortController();
        const tick = runTick(handlers, { timeoutMs: 10_000 }, controller.signal);
        await started;
        controller.abort();
        await tick;

        expect(observedSignal?.aborted).toBe(true);
        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("pending");
        expect(stored?.attempts).toBe(0);
        expect(stored?.claimedBy).toBeUndefined();
        expect(stored?.claimedAt).toBeUndefined();
    });

    it("releases unprocessed claimed events when AbortSignal fires during a batch", async () => {
        for (let index = 0; index < 3; index += 1) {
            await enqueue("test.abort-batch", index);
        }
        const handlers = new OutboxHandlers();
        const controller = new AbortController();
        let calls = 0;
        handlers.register("test.abort-batch", async () => {
            calls += 1;
            if (calls === 2) controller.abort();
        });

        await runTick(handlers, { batchSize: 20 }, controller.signal);

        expect(calls).toBeLessThanOrEqual(2);
        expect(await OutboxModel.countDocuments({ status: "delivered" })).toBe(1);
        const pending = await OutboxModel.find({ status: "pending" }).exec();
        expect(pending).toHaveLength(2);
        expect(pending.every((row) => row.attempts === 0)).toBe(true);
        expect(pending.every((row) => row.claimedBy === undefined)).toBe(true);
    });

    it("treats the attempt ceiling as terminal dead-letter and never claims it again", async () => {
        const doc = await enqueue("test.terminal", 1);
        const handlers = new OutboxHandlers();
        let calls = 0;
        handlers.register("test.terminal", async () => {
            calls += 1;
            throw new Error("permanent provider rejection");
        });

        for (let attempt = 1; attempt <= outbox_max_attempts; attempt += 1) {
            await runTick(handlers);
            await OutboxModel.updateOne({ _id: doc._id }, { $set: { nextAttemptAt: new Date(0) } });
        }
        expect(calls).toBe(outbox_max_attempts);
        let stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("failed");
        expect(stored?.attempts).toBe(outbox_max_attempts);

        // Even with due date reset, a terminal dead letter is not claimed or delivered again.
        await OutboxModel.updateOne({ _id: doc._id }, { $set: { nextAttemptAt: new Date(0) } });
        await runTick(handlers);
        expect(calls).toBe(outbox_max_attempts);
        stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("failed");
    });

    it("does nothing when the job starts with an already-aborted signal", async () => {
        await enqueue("test.pre-aborted", 1);
        const handlers = new OutboxHandlers();
        let called = false;
        handlers.register("test.pre-aborted", async () => {
            called = true;
        });
        const controller = new AbortController();
        controller.abort();
        await runTick(handlers, {}, controller.signal);
        expect(called).toBe(false);
        expect(await OutboxModel.countDocuments({ status: "pending" })).toBe(1);
    });
});
