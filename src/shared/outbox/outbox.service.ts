import { randomUUID } from "node:crypto";
import type { ClientSession } from "mongoose";
import { OutboxModel, type OutboxDoc } from "@shared/outbox/outbox.model.js";
import { logger } from "@utils/logger.js";

export interface EnqueueInput {
    readonly aggregateType: string;
    readonly aggregateId: string;
    readonly type: string;
    readonly payload: Readonly<Record<string, unknown>>;
    /** Stable logical-delivery key; omit only for fire-and-forget events. */
    readonly dedupeKey?: string;
    readonly eventId?: string;
}

const one_minute_ms = 60_000;
/** Hard ceiling on one claim batch; callers cannot request an unbounded worker batch. */
export const outbox_claim_batch_max = 100;
/** Most stuck processing rows one release pass may load; the next tick continues the backlog. */
const stuck_release_batch = 200;

/** Per-event delivery timeout so one slow handler cannot hold the worker indefinitely. */
export const outbox_delivery_timeout_ms = 30_000;

/**
 * Exponential backoff schedule (infrastructure default until X-NOT-01
 * sets delivery policy): 1m → 5m → 30m → 2h → 12h, capped at 12h.
 */
export const outbox_backoff_ms = (attempt: number): number => {
    const schedule = [
        one_minute_ms,
        5 * one_minute_ms,
        30 * one_minute_ms,
        2 * 3_600_000,
        12 * 3_600_000,
    ];
    return schedule[Math.min(Math.max(attempt - 1, 0), schedule.length - 1)] ?? 12 * 3_600_000;
};

/** Attempt ceiling until an approved delivery policy replaces it. */
export const outbox_max_attempts = 5;

/**
 * Outbox persistence + worker primitives (M2-T07 infrastructure).
 *
 * Phase-1 guarantees, all policy-independent:
 * - enqueue inside the caller's transaction is atomic with the business
 *   write (pass the session);
 * - delivery is at-least-once: a crash after handler success but before
 *   the delivered-mark may redeliver, so handlers MUST be idempotent
 *   per eventId (dedupeKey uniqueness prevents duplicate *enqueue*,
 *   not duplicate *handling*);
 * - failure state persists (`failed` after `outbox_max_attempts`) with
 *   the last error — nothing is silently dropped;
 * - the worker runs on the existing lease scheduler, so exactly one
 *   process polls at a time per deployment.
 *
 * No handlers are registered by this module: which events/channels
 * exist is X-NOT-01 policy and lands separately.
 */
export class OutboxService {
    public async enqueue(
        input: EnqueueInput,
        options: { readonly session?: ClientSession } = {},
    ): Promise<OutboxDoc> {
        const [doc] = await OutboxModel.create(
            [
                {
                    eventId: input.eventId ?? randomUUID(),
                    aggregateType: input.aggregateType,
                    aggregateId: input.aggregateId,
                    type: input.type,
                    payload: input.payload,
                    ...(input.dedupeKey !== undefined && { dedupeKey: input.dedupeKey }),
                    status: "pending",
                    attempts: 0,
                    nextAttemptAt: new Date(),
                },
            ],
            options.session ? { session: options.session } : {},
        );
        return doc as OutboxDoc;
    }

    /**
     * Atomically claims up to `limit` due rows for this worker (lease via claimedBy).
     *
     * Each claim is a single conditional findOneAndUpdate on a pending due row, repeated up to the clamped batch
     * size. Concurrent workers cannot win the same row, and the worker never pre-loads an unbounded candidate
     * list because a competing worker may claim it first. The ceiling is code-defined, so a caller cannot make
     * the worker load an unbounded batch.
     */
    public async claimBatch(
        workerId: string,
        limit: number,
        now = new Date(),
    ): Promise<OutboxDoc[]> {
        const max = Number.isFinite(limit)
            ? Math.min(Math.max(Math.trunc(limit), 0), outbox_claim_batch_max)
            : 0;
        if (max === 0) return [];
        const claimed: OutboxDoc[] = [];
        for (let index = 0; index < max; index += 1) {
            const won = await OutboxModel.findOneAndUpdate(
                { status: "pending", nextAttemptAt: { $lte: now } },
                { $set: { status: "processing", claimedBy: workerId, claimedAt: now } },
                { sort: { createdAt: 1 }, returnDocument: "after" },
            ).exec();
            if (!won) break;
            claimed.push(won);
        }
        return claimed;
    }

    /**
     * Releases this worker's claim without consuming an attempt (no-handler
     * path). Returns whether the claim was still ours, so callers do not count
     * a release that did not happen.
     */
    public async releaseClaim(id: string, workerId: string): Promise<boolean> {
        const result = await OutboxModel.updateOne(
            { _id: id, status: "processing", claimedBy: workerId },
            { $set: { status: "pending" }, $unset: { claimedBy: "", claimedAt: "" } },
        ).exec();
        return result.matchedCount === 1;
    }

    /**
     * Marks a claimed row delivered.
     *
     * The update is conditional on the row still being `processing` and still owned by the same worker
     * (`claimedBy`), so a stale worker whose lease was recovered and reclaimed cannot acknowledge or overwrite a
     * newer lease. Returns `false` in that case; callers must only count a delivery metric on `true`.
     */
    public async markDelivered(id: string, workerId: string, now = new Date()): Promise<boolean> {
        const result = await OutboxModel.updateOne(
            { _id: id, status: "processing", claimedBy: workerId },
            {
                $set: { status: "delivered", deliveredAt: now },
                $unset: { claimedBy: "", claimedAt: "" },
            },
        ).exec();
        return result.matchedCount === 1;
    }

    /**
     * Records a failed attempt. Returns the resulting persisted status:
     * `pending` (retry scheduled), `failed` (attempt ceiling reached), or
     * `superseded` (another worker owns the row now — nothing was recorded, so
     * the caller must not count this attempt).
     */
    public async markFailed(
        doc: OutboxDoc,
        errorMessage: string,
        now = new Date(),
    ): Promise<"pending" | "failed" | "superseded"> {
        const attempts = doc.attempts + 1;
        const dead = attempts >= outbox_max_attempts;
        const result = await OutboxModel.updateOne(
            {
                _id: doc._id,
                status: "processing",
                claimedBy: doc.claimedBy,
                ...(doc.claimedAt ? { claimedAt: doc.claimedAt } : {}),
            },
            {
                $set: {
                    status: dead ? "failed" : "pending",
                    attempts,
                    lastError: errorMessage.slice(0, 500),
                    ...(dead
                        ? {}
                        : { nextAttemptAt: new Date(now.getTime() + outbox_backoff_ms(attempts)) }),
                },
                $unset: { claimedBy: "", claimedAt: "" },
            },
        ).exec();
        // Another worker owns the row now (lease lost/reclaimed): leave its
        // state alone and tell the caller no outcome was recorded.
        if (result.matchedCount === 0) return "superseded";
        if (dead) {
            logger.error(
                { eventId: doc.eventId, type: doc.type, attempts },
                "outbox event dead-lettered after max attempts",
            );
        }
        return dead ? "failed" : "pending";
    }

    /**
     * Re-queues stuck `processing` rows (worker died mid-batch), counting the
     * crashed attempt.
     *
     * Returns the release count *and* the event types that the release
     * dead-lettered, so the worker can emit bounded delivery metrics for lease
     * recovery instead of leaving it observable only through a log line.
     */
    public async releaseStuck(olderThan: Date, limit = stuck_release_batch): Promise<StuckRelease> {
        const batch = Number.isFinite(limit)
            ? Math.min(Math.max(Math.trunc(limit), 1), stuck_release_batch)
            : 1;
        const stuck = await OutboxModel.find({
            status: "processing",
            claimedAt: { $lt: olderThan },
        })
            .sort({ claimedAt: 1, _id: 1 })
            .limit(batch)
            .select({ _id: 1, eventId: 1, attempts: 1, type: 1 })
            .lean()
            .exec();
        const deadLetteredTypes: string[] = [];
        let released = 0;
        for (const row of stuck) {
            const attempts = row.attempts + 1;
            const dead = attempts >= outbox_max_attempts;
            const result = await OutboxModel.updateOne(
                { _id: row._id, status: "processing", claimedAt: { $lt: olderThan } },
                {
                    $set: {
                        status: dead ? "failed" : "pending",
                        attempts,
                        ...(dead
                            ? { lastError: "worker crashed during delivery (stuck lease released)" }
                            : { nextAttemptAt: new Date() }),
                    },
                    $unset: { claimedBy: "", claimedAt: "" },
                },
            ).exec();
            if (result.matchedCount === 0) continue;
            released += 1;
            if (dead) {
                deadLetteredTypes.push(row.type);
                logger.error(
                    { eventId: row.eventId, type: row.type, attempts },
                    "outbox event dead-lettered after stuck-lease release",
                );
            }
        }
        return { released, deadLetteredTypes };
    }

    /**
     * Pending + processing backlog for the gauge refresh.
     *
     * Types come from stored rows, but only *registered* types get a labelled
     * gauge; everything else is aggregated into one label-free count, so metric
     * cardinality stays bounded by code rather than by data volume.
     */
    public async pendingCounts(types: readonly string[]): Promise<PendingCounts> {
        const byType: Record<string, number> = {};
        for (const type of types) {
            byType[type] = await OutboxModel.countDocuments({
                type,
                status: { $in: ["pending", "processing"] },
            }).exec();
        }
        const unhandled = await OutboxModel.countDocuments({
            status: { $in: ["pending", "processing"] },
            ...(types.length > 0 && { type: { $nin: [...types] } }),
        }).exec();
        const active = await OutboxModel.countDocuments({ status: "processing" }).exec();
        return { byType, unhandled, active };
    }
}

export interface StuckRelease {
    readonly released: number;
    /** Event types dead-lettered by this release (one entry per affected row). */
    readonly deadLetteredTypes: readonly string[];
}

export interface PendingCounts {
    readonly byType: Readonly<Record<string, number>>;
    readonly unhandled: number;
    /** Rows currently leased by a worker (`status=processing`), label-free. */
    readonly active: number;
}

export const outboxService = new OutboxService();

export interface OutboxHandlerContext {
    /** Aborts when the scheduler shuts down or the per-event delivery timeout fires. */
    readonly signal: AbortSignal;
}

export type OutboxHandler = (doc: OutboxDoc, context?: OutboxHandlerContext) => Promise<void>;

/** Registry of event-type handlers. Empty until policy-approved handlers land. */
export class OutboxHandlers {
    private readonly handlers = new Map<string, OutboxHandler>();

    public register(type: string, handler: OutboxHandler): void {
        if (this.handlers.has(type)) throw new Error(`outbox handler already registered: ${type}`);
        this.handlers.set(type, handler);
    }

    public get(type: string): OutboxHandler | undefined {
        return this.handlers.get(type);
    }

    public registeredTypes(): readonly string[] {
        return [...this.handlers.keys()];
    }
}

export const outboxHandlers = new OutboxHandlers();
