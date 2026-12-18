import { Schema, model, type Types } from "mongoose";
import {
    outbox_collection,
    outbox_statuses,
    type OutboxStatus,
} from "@shared/outbox/outbox.constants.js";

/**
 * Transactional outbox event (M2-T07 infrastructure).
 *
 * Rows are written in the same transaction as the business change that
 * caused the event (`enqueue` inside `withTransaction`), so an event can
 * never be lost — or published for a write that rolled back. A lease
 * worker later delivers each row through a registered handler.
 *
 * Policy is deliberately NOT encoded here: which events exist, which
 * channels/recipients they target, retry counts and retention all await
 * X-NOT-01 approval. This schema only fixes storage + delivery state:
 *
 * - `dedupeKey` is unique when present: `(dedupeKey)` prevents the same
 *   logical delivery from being enqueued twice;
 * - `status` walks pending → processing → delivered | failed;
 * - `attempts`/`nextAttemptAt` drive backoff; at the attempt ceiling the
 *   row becomes `failed` (dead-letter) and stays queryable for ops.
 */
export { outbox_statuses, type OutboxStatus } from "@shared/outbox/outbox.constants.js";

export interface OutboxDoc {
    readonly _id: Types.ObjectId;
    eventId: string;
    aggregateType: string;
    aggregateId: string;
    type: string;
    payload: Record<string, unknown>;
    dedupeKey?: string;
    status: OutboxStatus;
    attempts: number;
    nextAttemptAt: Date;
    lastError?: string;
    claimedBy?: string;
    claimedAt?: Date;
    deliveredAt?: Date;
    createdAt: Date;
    updatedAt: Date;
}

const outboxSchema = new Schema<OutboxDoc>(
    {
        eventId: { type: String, required: true, unique: true, trim: true, maxlength: 128 },
        aggregateType: { type: String, required: true, trim: true, maxlength: 64 },
        aggregateId: { type: String, required: true, trim: true, maxlength: 128 },
        type: { type: String, required: true, trim: true, maxlength: 128 },
        payload: { type: Schema.Types.Mixed, required: true, default: {} },
        dedupeKey: { type: String, trim: true, maxlength: 256 },
        status: { type: String, enum: outbox_statuses, required: true, default: "pending" },
        attempts: { type: Number, required: true, default: 0 },
        nextAttemptAt: { type: Date, required: true, default: () => new Date() },
        lastError: { type: String, maxlength: 500 },
        claimedBy: String,
        claimedAt: Date,
        deliveredAt: Date,
    },
    { collection: outbox_collection, timestamps: true, versionKey: false },
);

// Worker claim query: due pending rows, oldest first.
outboxSchema.index({ status: 1, nextAttemptAt: 1, createdAt: 1 });
// One logical delivery at most once.
outboxSchema.index({ dedupeKey: 1 }, { unique: true, sparse: true });

export const OutboxModel = model<OutboxDoc>("OutboxEvent", outboxSchema);
