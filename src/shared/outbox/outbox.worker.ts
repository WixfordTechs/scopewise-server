import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { outboxHandlers, outboxService } from "@shared/outbox/outbox.service.js";
import type { JobDefinition } from "@shared/jobs/job.types.js";
import { logger } from "@utils/logger.js";

const worker_batch_size = 20;
const stuck_after_ms = 10 * 60_000;

/**
 * Outbox polling job for the lease scheduler (M2-T07 infrastructure).
 *
 * Runs on the existing Mongo-lease scheduler — no queue service needed.
 * Each tick: release stuck claims, claim a due batch, deliver through
 * the registered handler, persist outcome. Events with no handler are
 * left pending **and logged once per tick** (visible backlog, never
 * silently dropped or fake-delivered) until policy-approved handlers
 * register for their type.
 *
 * Not registered in `server.ts` yet: delivery handlers are X-NOT-01
 * policy. Registering this job with zero handlers is safe (it only
 * claims/releases rows) but pointless until the first handler lands.
 */
export const makeOutboxJob = (intervalMs = 30_000): JobDefinition => ({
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

        const batch = await outboxService.claimBatch(workerId, worker_batch_size, now);
        for (const doc of batch) {
            const handler = outboxHandlers.get(doc.type);
            if (!handler) {
                logger.warn(
                    { eventId: doc.eventId, type: doc.type },
                    "outbox: no handler registered; event left pending",
                );
                await outboxService.markFailed(doc, `no handler registered for ${doc.type}`, now);
                continue;
            }
            try {
                await handler(doc);
                await outboxService.markDelivered(doc._id.toString(), new Date());
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                logger.warn(
                    { err, eventId: doc.eventId, type: doc.type },
                    "outbox delivery attempt failed",
                );
                await outboxService.markFailed(doc, message, new Date());
            }
        }
    },
});
