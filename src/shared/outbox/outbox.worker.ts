import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import {
    outboxHandlers,
    outboxService,
    type OutboxHandlers,
} from "@shared/outbox/outbox.service.js";
import type { JobDefinition } from "@shared/jobs/job.types.js";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { logger } from "@utils/logger.js";

const worker_batch_size = 20;
const stuck_after_ms = 10 * 60_000;

/**
 * Event types currently exported as labelled `outbox_pending` gauges.
 *
 * Kept at module scope so a type that loses its handler is *removed* from the
 * gauge instead of leaving a stale series behind. Types never come from
 * payloads or recipients — only from the handler registry or stored rows.
 */
const exportedPendingTypes = new Set<string>();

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
 * Metric correctness (M2-T10 audit): an outcome is counted only when the
 * corresponding state transition was actually persisted. A lost lease
 * (`markDelivered`/`markFailed` matched no row) is reported as `superseded`,
 * never as `delivered`/`retry`, and a stuck-lease dead-letter is counted as
 * `dead_letter` from the release itself.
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
        const metrics = MetricsRegistry.get();
        const workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
        const now = new Date();
        const stuck = await outboxService.releaseStuck(new Date(now.getTime() - stuck_after_ms));
        if (stuck.released > 0) {
            logger.warn({ released: stuck.released }, "outbox: released stuck processing rows");
        }
        // Lease recovery that crossed the attempt ceiling is a real
        // dead-letter, so it is counted like any other dead-letter.
        for (const type of stuck.deadLetteredTypes) {
            metrics.outboxDeliveriesTotal.inc({ type, outcome: "dead_letter" });
        }
        if (stuck.deadLetteredTypes.length > 0) {
            logger.warn(
                { deadLettered: stuck.deadLetteredTypes.length },
                "outbox: stuck-lease release dead-lettered events",
            );
        }

        const refreshPending = async (): Promise<void> => {
            try {
                const types = handlers.registeredTypes();
                const counts = await outboxService.pendingCounts(types);
                for (const type of types) {
                    metrics.outboxPending.set({ type }, counts.byType[type] ?? 0);
                    exportedPendingTypes.add(type);
                }
                // Drop gauges for types that no longer have a handler.
                for (const stale of exportedPendingTypes) {
                    if (types.includes(stale)) continue;
                    metrics.outboxPending.remove({ type: stale });
                    exportedPendingTypes.delete(stale);
                }
                metrics.outboxUnhandledPending.set(counts.unhandled);
            } catch (err) {
                // Observability must never block delivery.
                logger.debug({ err }, "outbox: pending gauge refresh failed");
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
                const releasedClaim = await outboxService.releaseClaim(
                    doc._id.toString(),
                    workerId,
                );
                // Counted only when the processing→pending transition was
                // actually recorded; the primary backlog signal is
                // outbox_pending_unhandled.
                if (releasedClaim) {
                    metrics.outboxDeliveriesTotal.inc({ type: doc.type, outcome: "no_handler" });
                }
                continue;
            }
            try {
                await handler(doc);
                const delivered = await outboxService.markDelivered(doc._id.toString(), new Date());
                if (delivered) {
                    metrics.outboxDeliveriesTotal.inc({ type: doc.type, outcome: "delivered" });
                } else {
                    metrics.outboxDeliveriesTotal.inc({ type: doc.type, outcome: "superseded" });
                    logger.warn(
                        { eventId: doc.eventId, type: doc.type },
                        "outbox: delivery not recorded; claim was lost before the mark",
                    );
                }
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                logger.warn(
                    { err, eventId: doc.eventId, type: doc.type },
                    "outbox delivery attempt failed",
                );
                const outcome = await outboxService.markFailed(doc, message, new Date());
                if (outcome === "superseded") {
                    metrics.outboxDeliveriesTotal.inc({ type: doc.type, outcome: "superseded" });
                    logger.warn(
                        { eventId: doc.eventId, type: doc.type },
                        "outbox: failure not recorded; claim was lost before the mark",
                    );
                } else {
                    metrics.outboxDeliveriesTotal.inc({
                        type: doc.type,
                        outcome: outcome === "failed" ? "dead_letter" : "retry",
                    });
                }
            }
        }
        await refreshPending();
    },
});
