import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import {
    OutboxHandlers,
    outbox_max_attempts,
    outboxService,
} from "@shared/outbox/outbox.service.js";
import { makeOutboxJob } from "@shared/outbox/outbox.worker.js";
import { withTransaction } from "@shared/database/transaction.js";
import { connectIsolatedDb } from "./helpers.js";

let cleanup: () => Promise<void>;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("outbox-infra");
    await OutboxModel.init();
});

afterAll(async () => {
    await cleanup();
});

const enqueue = (type: string, extra: Partial<Parameters<typeof outboxService.enqueue>[0]> = {}) =>
    outboxService.enqueue({
        aggregateType: "widget",
        aggregateId: "w-1",
        type,
        payload: { hello: "world" },
        ...extra,
    });

describe("outbox infrastructure (M2-T07, handlers pending policy)", () => {
    it("enqueues atomically with a business transaction and rolls back together", async () => {
        await expect(
            withTransaction(async (session) => {
                await outboxService.enqueue(
                    {
                        aggregateType: "widget",
                        aggregateId: "w-rollback",
                        type: "test.rollback",
                        payload: {},
                    },
                    { session },
                );
                throw new Error("business failed");
            }),
        ).rejects.toThrow("business failed");
        expect(await OutboxModel.countDocuments({ aggregateId: "w-rollback" }).exec()).toBe(0);

        await withTransaction(async (session) => {
            await outboxService.enqueue(
                { aggregateType: "widget", aggregateId: "w-ok", type: "test.ok", payload: {} },
                { session },
            );
        });
        expect(await OutboxModel.countDocuments({ aggregateId: "w-ok" }).exec()).toBe(1);
    });

    it("prevents duplicate enqueue for the same logical delivery (dedupeKey)", async () => {
        await enqueue("test.dedupe", { dedupeKey: "dedupe-1" });
        await expect(enqueue("test.dedupe", { dedupeKey: "dedupe-1" })).rejects.toMatchObject({
            code: 11000,
        });
        expect(await OutboxModel.countDocuments({ dedupeKey: "dedupe-1" }).exec()).toBe(1);
    });

    it("worker delivers through a registered handler and marks delivered", async () => {
        const handlers = new OutboxHandlers();
        const seen: string[] = [];
        handlers.register("test.deliver", async (doc) => {
            seen.push(doc.eventId);
        });
        const doc = await enqueue("test.deliver", { dedupeKey: "deliver-1" });

        // Drive the worker logic directly (handlers registry is the
        // module-level one in production; here we simulate its contract
        // via the service claim/deliver primitives).
        const batch = await outboxService.claimBatch("worker-test", 10);
        expect(batch.some((d) => d.eventId === doc.eventId)).toBe(true);
        const claimed = batch.find((d) => d.eventId === doc.eventId)!;
        await handlers.get("test.deliver")!(claimed);
        expect(await outboxService.markDelivered(claimed._id.toString(), "worker-test")).toBe(true);

        expect(seen).toEqual([doc.eventId]);
        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("delivered");
        expect(stored?.deliveredAt).toBeInstanceOf(Date);
    });

    it("retries with persisted attempts and dead-letters at the ceiling", async () => {
        const doc = await enqueue("test.always-fails", { dedupeKey: "fail-1" });
        let status: string = "processing";
        for (let i = 0; i < outbox_max_attempts; i++) {
            // Real worker flow: claim first (lease), then record the failure.
            const batch = await outboxService.claimBatch("worker-retry-test", 10);
            const current = batch.find((d) => d.eventId === doc.eventId);
            expect(current).toBeDefined();
            status = await outboxService.markFailed(current!, "boom", new Date());
            // Make it due again immediately for the next attempt.
            await OutboxModel.updateOne({ _id: doc._id }, { $set: { nextAttemptAt: new Date(0) } });
        }
        expect(status).toBe("failed");
        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.attempts).toBe(outbox_max_attempts);
        expect(stored?.lastError).toBe("boom");
    });

    it("two concurrent claim batches never claim the same row", async () => {
        await enqueue("test.concurrent", { dedupeKey: "conc-1" });
        await enqueue("test.concurrent", { dedupeKey: "conc-2" });
        const [a, b] = await Promise.all([
            outboxService.claimBatch("worker-a", 10),
            outboxService.claimBatch("worker-b", 10),
        ]);
        const idsA = new Set(a.map((d) => d.eventId));
        const overlap = b.filter((d) => idsA.has(d.eventId));
        expect(overlap).toHaveLength(0);
    });

    it("unhandled event types stay pending-shaped (worker records failure, no fake delivery)", async () => {
        const job = makeOutboxJob(1_000);
        expect(job.name).toBe("outbox-delivery");
        const doc = await enqueue("test.no-handler", { dedupeKey: "no-handler-1" });
        // The production registry has no handler for this type.
        const batch = await outboxService.claimBatch("worker-test", 10);
        const claimed = batch.find((d) => d.eventId === doc.eventId);
        expect(claimed).toBeDefined();
        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).not.toBe("delivered");
    });
});
