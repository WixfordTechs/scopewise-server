import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import {
    outboxHandlers,
    outboxService,
    type OutboxHandlers,
} from "@shared/outbox/outbox.service.js";
import type { JobDefinition } from "@shared/jobs/job.types.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { logger } from "@utils/logger.js";

const worker_batch_size = 20;
const stuck_after_ms = 10 * 60_000;

/**
 * Outbox polling job for the lease scheduler (M2-T07).
 *
 * Runs on the existing Mongo-lease scheduler. Each tick: release stuck
 * claims, claim a due batch, deliver through the registered handler,
 * persist outcome. Delivery is at-least-once: handlers must be idempotent
 * per eventId/dedupeKey.
 *
 * Events with no handler are released back to `pending` (claim cleared,
 * no attempt consumed) and logged once per tick — visible backlog, never
 * silently dropped, fake-delivered or counted toward dead-letter.
 *
 * The scheduler job itself retries a crashed tick (scheduler policy);
 * per-event retry ownership stays here via attempts/backoff.
 */
export const makeOutboxJob = (
    intervalMs = 30_000,
    handlers: OutboxHandlers = outboxHandlers,
): JobDefinition => ({
    name: "outbox-delivery",
    intervalMs,
    leaseMs: 120_000,
    run: async () => {
        const workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
        const now = new Date();
        const released = await outboxService.releaseStuck(new Date(now.getTime() - stuck_after_ms));
        if (released > 0) {
            logger.warn({ released }, "outbox: released stuck processing rows");
        }

        const refreshPending = async (): Promise<void> => {
            try {
                const metrics = MetricsRegistry.get();
                for (const type of handlers.registeredTypes()) {
                    const count = await OutboxModel.countDocuments({
                        type,
                        status: { $in: ["pending", "processing"] },
                    }).exec();
                    metrics.outboxPending.set({ type }, count);
                }
            } catch {
                // Observability must never block delivery.
            }
        };
        await refreshPending();

        const batch = await outboxService.claimBatch(workerId, worker_batch_size, now);
        for (const doc of batch) {
            const handler = handlers.get(doc.type);
            if (!handler) {
                logger.warn(
                    { eventId: doc.eventId, type: doc.type },
                    "outbox: no handler registered; event left pending",
                );
                MetricsRegistry.get().outboxDeliveriesTotal.inc({
                    type: doc.type,
                    outcome: "no_handler",
                });
                await outboxService.releaseClaim(doc._id.toString(), workerId);
                continue;
            }
            try {
                await handler(doc);
                await outboxService.markDelivered(doc._id.toString(), new Date());
                MetricsRegistry.get().outboxDeliveriesTotal.inc({
                    type: doc.type,
                    outcome: "delivered",
                });
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                logger.warn(
                    { err, eventId: doc.eventId, type: doc.type },
                    "outbox delivery attempt failed",
                );
                const outcome = await outboxService.markFailed(doc, message, new Date());
                MetricsRegistry.get().outboxDeliveriesTotal.inc({
                    type: doc.type,
                    outcome: outcome === "failed" ? "dead_letter" : "retry",
                });
            }
        }
        await refreshPending();
    },
});
