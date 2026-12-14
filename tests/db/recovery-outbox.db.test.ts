import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { outbox_collection } from "@shared/outbox/outbox.constants.js";
import {
    OutboxHandlers,
    outboxService,
    outbox_max_attempts,
} from "@shared/outbox/outbox.service.js";
import { makeOutboxJob } from "@shared/outbox/outbox.worker.js";
import { collectOutboxStatus, renderOutboxStatus } from "../../scripts/outbox-status.js";
import { connectIsolatedDbWithHandle, type IsolatedDb } from "./helpers.js";

/**
 * Outbox recovery evidence (M2-T13) against a real database, using the
 * production worker tick and the read-only inspection CLI.
 *
 * Proves the operational contract:
 *   - pending / unhandled / dead-letter events stay visible while delivery is
 *     failing, and are never deleted or silently reset,
 *   - inspection is strictly read-only: it neither delivers nor mutates rows,
 *   - recovery (a later successful tick) resumes delivery while preserving
 *     attempt history and dead-letter state,
 *   - inspection fails safely during a database outage and works again after
 *     reconnect, with no state loss.
 */

const deliverable = "user.verification_code.requested";
const unhandledType = "legacy.unknown_event";
const deadLetterId = "recovery-dead-letter";

let isolated: IsolatedDb;
let reportOutcome: (type: string, outcome: string) => Promise<number>;

beforeAll(async () => {
    isolated = await connectIsolatedDbWithHandle("recovery-outbox");
    await OutboxModel.init();
    reportOutcome = async (type: string, outcome: string): Promise<number> => {
        const text = await MetricsRegistry.get().render();
        for (const line of text.split("\n")) {
            if (
                line.startsWith("outbox_deliveries_total{") &&
                line.includes(`type="${type}"`) &&
                line.includes(`outcome="${outcome}"`)
            ) {
                return Number(line.trim().split(/\s+/).pop());
            }
        }
        return 0;
    };
});

afterAll(async () => {
    if (mongoose.connection.readyState === mongoose.ConnectionStates.connected) {
        await isolated.cleanup();
    } else {
        await mongoose.disconnect().catch(() => undefined);
    }
});

const runTick = async (handlers: OutboxHandlers): Promise<void> => {
    await makeOutboxJob(60_000, handlers).run({ signal: new AbortController().signal, attempt: 1 });
};

const resetOutbox = async (): Promise<void> => {
    await OutboxModel.deleteMany({});
};

const seedDeadLetter = async (): Promise<void> => {
    const now = new Date();
    await mongoose.connection.collection(outbox_collection).insertOne({
        eventId: deadLetterId,
        aggregateType: "user",
        aggregateId: "user_65f000000000000000000009",
        type: deliverable,
        payload: { to: "customer@example.test", code: "123456" },
        status: "failed",
        attempts: outbox_max_attempts,
        lastError: "provider rejected message",
        nextAttemptAt: now,
        createdAt: now,
        updatedAt: now,
    });
};

const seedUnhandled = async (): Promise<void> => {
    await outboxService.enqueue({
        aggregateType: "user",
        aggregateId: "user_65f000000000000000000010",
        type: unhandledType,
        payload: { to: "customer@example.test" },
        dedupeKey: "recovery-unhandled-1",
    });
};

const seedPending = async (): Promise<string> => {
    const doc = await outboxService.enqueue({
        aggregateType: "user",
        aggregateId: "user_65f000000000000000000011",
        type: deliverable,
        payload: { to: "customer@example.test", code: "123456" },
        dedupeKey: "recovery-pending-1",
    });
    return doc.eventId;
};

const snapshot = async () => OutboxModel.find({}).sort({ eventId: 1 }).lean().exec();

describe("outbox recovery and inspection (M2-T13)", () => {
    it("keeps failing, unhandled and dead-letter events visible during a delivery failure", async () => {
        await resetOutbox();
        const pendingEventId = await seedPending();
        await seedUnhandled();
        await seedDeadLetter();

        const handlers = new OutboxHandlers();
        handlers.register(deliverable, async () => {
            throw new Error("smtp temporarily unavailable");
        });

        await runTick(handlers);

        const retried = await OutboxModel.findOne({ eventId: pendingEventId }).exec();
        expect(retried?.status).toBe("pending");
        expect(retried?.attempts).toBe(1);

        const report = await collectOutboxStatus({ limit: 20 });
        const text = renderOutboxStatus(report);

        // Backlog = the retried row + the unhandled row.
        expect(report.pending.total).toBe(2);
        expect(report.pending.unhandled).toBe(1);
        expect(report.pending.unhandledByType).toEqual([{ type: unhandledType, count: 1 }]);
        expect(report.deadLetters.total).toBe(1);
        expect(report.deadLetters.preview[0]?.attempts).toBe(outbox_max_attempts);
        expect(text).toContain(unhandledType);
        expect(text).toContain("do not delete them");
        // The failed attempt is recorded on the row (visible to operations
        // through the dead-letter list once it reaches the ceiling). A pending
        // retry is deliberately not reported as a dead letter.
        expect(retried?.lastError).toContain("smtp temporarily unavailable");
    });

    it("inspection never delivers or mutates events", async () => {
        const handler = vi.fn(async () => undefined);
        const handlers = new OutboxHandlers();
        handlers.register(deliverable, handler);

        const deliveredBefore = await reportOutcome(deliverable, "delivered");
        const before = await snapshot();

        const report = await collectOutboxStatus({ limit: 20 });
        renderOutboxStatus(report);

        expect(handler).not.toHaveBeenCalled();
        expect(await snapshot()).toEqual(before);
        expect(await reportOutcome(deliverable, "delivered")).toBe(deliveredBefore);
    });

    it("resumes delivery without resetting attempts or dead-letter state", async () => {
        const handlers = new OutboxHandlers();
        handlers.register(deliverable, async () => undefined);

        // Simulate the retry backoff window elapsing (time passing in
        // production). This is test timing, not a delivery-state reset.
        const pending = await OutboxModel.findOne({
            type: deliverable,
            status: "pending",
        }).exec();
        expect(pending).not.toBeNull();
        await OutboxModel.updateOne(
            { _id: pending?._id },
            { $set: { nextAttemptAt: new Date(0) } },
        ).exec();

        const deliveredBefore = await reportOutcome(deliverable, "delivered");
        await runTick(handlers);
        expect((await reportOutcome(deliverable, "delivered")) - deliveredBefore).toBe(1);

        // The retried row is now delivered; its attempt history is preserved.
        const delivered = await OutboxModel.findOne({
            type: deliverable,
            status: "delivered",
        }).exec();
        expect(delivered?.attempts).toBe(1);

        // The dead letter was not retried, reset or deleted by recovery.
        const dead = await OutboxModel.findOne({ eventId: deadLetterId }).exec();
        expect(dead?.status).toBe("failed");
        expect(dead?.attempts).toBe(outbox_max_attempts);

        // The unhandled event is still pending with no attempt consumed.
        const unhandled = await OutboxModel.findOne({ type: unhandledType }).exec();
        expect(unhandled?.status).toBe("pending");
        expect(unhandled?.attempts).toBe(0);

        const report = await collectOutboxStatus({ limit: 20 });
        expect(report.pending.total).toBe(1);
        expect(report.pending.unhandled).toBe(1);
        expect(report.deadLetters.total).toBe(1);
    });

    it("fails inspection safely during an outage and recovers with no state loss", async () => {
        const before = await snapshot();

        mongoose.set("bufferCommands", false);
        await mongoose.disconnect();
        try {
            await expect(collectOutboxStatus({ limit: 20 })).rejects.toBeDefined();
        } finally {
            mongoose.set("bufferCommands", true);
        }

        await isolated.reconnect();
        const report = await collectOutboxStatus({ limit: 20 });

        expect(report.pending.total).toBe(1);
        expect(report.pending.unhandled).toBe(1);
        expect(report.deadLetters.total).toBe(1);
        // Nothing was reset, repaired or delivered by the failed inspection.
        expect(await snapshot()).toEqual(before);
    });
});
