import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import {
    outboxHandlers,
    outboxService,
    outbox_delivery_timeout_ms,
    type OutboxHandler,
    type OutboxHandlers,
} from "@shared/outbox/outbox.service.js";
import type { OutboxDoc } from "@shared/outbox/outbox.model.js";
import type { JobDefinition } from "@shared/jobs/job.types.js";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { logger } from "@utils/logger.js";

const worker_batch_size = 20;
const max_worker_batch_size = 100;
const stuck_after_ms = 10 * 60_000;
const max_delivery_timeout_ms = 100_000;

export interface OutboxWorkerOptions {
    /** Strict maximum rows processed in one tick (clamped to 1..100; default 20). */
    readonly batchSize?: number;
    /** Per-event delivery timeout (clamped to 1ms..100s; default 30s). */
    readonly timeoutMs?: number;
    /** Age after which a processing row's lease is considered stuck (default 10 min). */
    readonly stuckAfterMs?: number;
}

const clampInt = (value: number | undefined, min: number, max: number, fallback: number): number =>
    value !== undefined && Number.isFinite(value)
        ? Math.min(Math.max(Math.trunc(value), min), max)
        : fallback;

/**
 * Event types currently exported as labelled `outbox_pending` gauges.
 *
 * Kept at module scope so a type that loses its handler is *removed* from the
 * gauge instead of leaving a stale series behind. Types never come from
 * payloads or recipients — only from the handler registry or stored rows.
 */
const exportedPendingTypes = new Set<string>();

/**
 * Runs one handler attempt with a bounded timeout and an abort signal.
 *
 * The handler receives a signal that aborts on scheduler shutdown, lease loss or the per-event timeout. The
 * worker never waits on one slow handler forever: a timeout becomes a retryable failure (bounded attempts).
 */
const runHandlerWithTimeout = async (
    handler: OutboxHandler,
    doc: OutboxDoc,
    parentSignal: AbortSignal,
    timeoutMs: number,
): Promise<void> => {
    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = (): void => controller.abort(parentSignal.reason);
    if (parentSignal.aborted) {
        controller.abort(parentSignal.reason);
    } else {
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error("outbox delivery timed out"));
    }, timeoutMs);
    timer.unref?.();

    const handlerPromise = Promise.resolve().then(() =>
        handler(doc, { signal: controller.signal }),
    );
    const abortPromise = new Promise<never>((_, reject) => {
        const onControllerAbort = (): void => {
            reject(
                timedOut
                    ? new Error(`outbox delivery timed out after ${timeoutMs}ms`)
                    : new Error("outbox delivery aborted"),
            );
        };
        if (controller.signal.aborted) onControllerAbort();
        else controller.signal.addEventListener("abort", onControllerAbort, { once: true });
    });
    try {
        await Promise.race([handlerPromise, abortPromise]);
    } finally {
        clearTimeout(timer);
        parentSignal.removeEventListener("abort", onParentAbort);
    }
};

/**
 * Outbox polling job for the lease scheduler (M2-T07).
 *
 * Runs on the existing Mongo-lease scheduler. Each tick: release stuck
 * claims, claim a bounded due batch, deliver through the registered handler,
 * persist outcome. Delivery is at-least-once: handlers must be idempotent
 * per eventId/dedupeKey.
 *
 * Events with no handler are released back to `pending` (claim cleared,
 * no attempt consumed) and logged once per tick — visible backlog, never
 * silently dropped, fake-delivered or counted toward dead-letter.
 *
 * Every handler invocation is bounded by a per-event timeout so one slow
 * event cannot block the worker forever, and the scheduler's abort signal is
 * honoured between events and passed to the handler. When shutdown aborts an
 * in-flight attempt or the remaining batch, unacknowledged claims are released
 * without consuming an attempt.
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
    options: OutboxWorkerOptions = {},
): JobDefinition => {
    const batchSize = clampInt(options.batchSize, 1, max_worker_batch_size, worker_batch_size);
    const timeoutMs = clampInt(
        options.timeoutMs,
        1,
        max_delivery_timeout_ms,
        outbox_delivery_timeout_ms,
    );
    const recoveryAgeMs = clampInt(options.stuckAfterMs, 1, 24 * 3_600_000, stuck_after_ms);

    return {
        name: "outbox-delivery",
        intervalMs,
        leaseMs: 120_000,
        run: async ({ signal }) => {
            if (signal.aborted) return;
            const metrics = MetricsRegistry.get();
            const workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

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
                    metrics.outboxActiveLeases.set(counts.active);
                } catch (err) {
                    // Observability must never block delivery.
                    logger.debug({ err }, "outbox: pending gauge refresh failed");
                }
            };

            const now = new Date();
            const stuck = await outboxService.releaseStuck(new Date(now.getTime() - recoveryAgeMs));
            if (stuck.released > 0) {
                metrics.outboxLeaseRecoveriesTotal.inc(stuck.released);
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

            await refreshPending();
            if (signal.aborted) return;

            const batch = await outboxService.claimBatch(workerId, batchSize, now);
            metrics.outboxActiveLeases.set(batch.length);

            const releaseRemaining = async (fromIndex: number): Promise<void> => {
                for (let index = fromIndex; index < batch.length; index += 1) {
                    const pendingDoc = batch[index];
                    if (!pendingDoc) continue;
                    await outboxService.releaseClaim(pendingDoc._id.toString(), workerId);
                }
            };

            try {
                for (let index = 0; index < batch.length; index += 1) {
                    const doc = batch[index];
                    if (!doc) continue;
                    if (signal.aborted) {
                        await releaseRemaining(index);
                        break;
                    }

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
                            metrics.outboxDeliveriesTotal.inc({
                                type: doc.type,
                                outcome: "no_handler",
                            });
                        }
                        metrics.outboxActiveLeases.set(Math.max(0, batch.length - index - 1));
                        continue;
                    }

                    metrics.outboxDeliveryAttemptsTotal.inc({ type: doc.type });
                    const startedAt = Date.now();
                    try {
                        await runHandlerWithTimeout(handler, doc, signal, timeoutMs);
                        const delivered = await outboxService.markDelivered(
                            doc._id.toString(),
                            workerId,
                            new Date(),
                        );
                        const elapsedSeconds = (Date.now() - startedAt) / 1_000;
                        if (delivered) {
                            metrics.outboxDeliveriesTotal.inc({
                                type: doc.type,
                                outcome: "delivered",
                            });
                            metrics.outboxDeliveryDuration.observe(
                                { outcome: "delivered" },
                                elapsedSeconds,
                            );
                        } else {
                            metrics.outboxDeliveriesTotal.inc({
                                type: doc.type,
                                outcome: "superseded",
                            });
                            metrics.outboxDeliveryDuration.observe(
                                { outcome: "superseded" },
                                elapsedSeconds,
                            );
                            logger.warn(
                                { eventId: doc.eventId, type: doc.type },
                                "outbox: delivery not recorded; claim was lost before the mark",
                            );
                        }
                    } catch (err) {
                        const message = err instanceof Error ? err.message : String(err);
                        const elapsedSeconds = (Date.now() - startedAt) / 1_000;
                        if (signal.aborted) {
                            logger.warn(
                                { eventId: doc.eventId, type: doc.type },
                                "outbox: delivery aborted during shutdown; claim released",
                            );
                            const releasedClaim = await outboxService.releaseClaim(
                                doc._id.toString(),
                                workerId,
                            );
                            if (releasedClaim) {
                                metrics.outboxDeliveriesTotal.inc({
                                    type: doc.type,
                                    outcome: "aborted",
                                });
                                metrics.outboxDeliveryDuration.observe(
                                    { outcome: "aborted" },
                                    elapsedSeconds,
                                );
                            }
                        } else {
                            logger.warn(
                                { err, eventId: doc.eventId, type: doc.type },
                                "outbox delivery attempt failed",
                            );
                            const outcome = await outboxService.markFailed(
                                doc,
                                message,
                                new Date(),
                            );
                            if (outcome === "superseded") {
                                metrics.outboxDeliveriesTotal.inc({
                                    type: doc.type,
                                    outcome: "superseded",
                                });
                                metrics.outboxDeliveryDuration.observe(
                                    { outcome: "superseded" },
                                    elapsedSeconds,
                                );
                                logger.warn(
                                    { eventId: doc.eventId, type: doc.type },
                                    "outbox: failure not recorded; claim was lost before the mark",
                                );
                            } else {
                                const outcomeLabel = outcome === "failed" ? "dead_letter" : "retry";
                                metrics.outboxDeliveriesTotal.inc({
                                    type: doc.type,
                                    outcome: outcomeLabel,
                                });
                                metrics.outboxDeliveryDuration.observe(
                                    { outcome: outcomeLabel },
                                    elapsedSeconds,
                                );
                            }
                        }
                    } finally {
                        metrics.outboxActiveLeases.set(Math.max(0, batch.length - index - 1));
                    }
                }
            } finally {
                await refreshPending();
            }
        },
    };
};
