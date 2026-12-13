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

    /** Claims the oldest due batch for this worker (lease via claimedBy). */
    public async claimBatch(
        workerId: string,
        limit: number,
        now = new Date(),
    ): Promise<OutboxDoc[]> {
        const due = await OutboxModel.find({ status: "pending", nextAttemptAt: { $lte: now } })
            .sort({ createdAt: 1 })
            .limit(limit)
            .exec();
        const claimed: OutboxDoc[] = [];
        for (const doc of due) {
            const won = await OutboxModel.findOneAndUpdate(
                { _id: doc._id, status: "pending" },
                { $set: { status: "processing", claimedBy: workerId, claimedAt: now } },
                { returnDocument: "after" },
            ).exec();
            if (won) claimed.push(won);
        }
        return claimed;
    }

    public async markDelivered(id: string, now = new Date()): Promise<void> {
        await OutboxModel.updateOne(
            { _id: id },
            { $set: { status: "delivered", deliveredAt: now } },
        ).exec();
    }

    /**
     * Records a failed attempt. Returns the resulting status: `pending`
     * (retry scheduled) or `failed` (attempt ceiling reached).
     */
    public async markFailed(
        doc: OutboxDoc,
        errorMessage: string,
        now = new Date(),
    ): Promise<"pending" | "failed"> {
        const attempts = doc.attempts + 1;
        const dead = attempts >= outbox_max_attempts;
        await OutboxModel.updateOne(
            { _id: doc._id },
            {
                $set: {
                    status: dead ? "failed" : "pending",
                    attempts,
                    lastError: errorMessage.slice(0, 500),
                    claimedBy: undefined,
                    claimedAt: undefined,
                    ...(dead
                        ? {}
                        : { nextAttemptAt: new Date(now.getTime() + outbox_backoff_ms(attempts)) }),
                },
            },
        ).exec();
        if (dead) {
            logger.error(
                { eventId: doc.eventId, type: doc.type, attempts },
                "outbox event dead-lettered after max attempts",
            );
        }
        return dead ? "failed" : "pending";
    }

    /** Re-queues stuck `processing` rows (worker died mid-batch). */
    public async releaseStuck(olderThan: Date): Promise<number> {
        const result = await OutboxModel.updateMany(
            { status: "processing", claimedAt: { $lt: olderThan } },
            {
                $set: { status: "pending", claimedBy: undefined, claimedAt: undefined },
            },
        ).exec();
        return result.modifiedCount;
    }
}

export const outboxService = new OutboxService();

export type OutboxHandler = (doc: OutboxDoc) => Promise<void>;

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
