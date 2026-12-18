/**
 * Outbox storage constants.
 *
 * Kept in their own module so read-only operational tooling can reference the
 * collection name and the persisted status vocabulary **without compiling the
 * mongoose model**. Compiling a model is not read-only: with `autoIndex`
 * enabled (non-production), mongoose builds that model's indexes as soon as
 * the connection opens. Keeping these values model-free is what lets
 * `scripts/outbox-status.ts` promise a query-only footprint.
 */
export const outbox_collection = "outbox_events";

/**
 * Persisted row states. `failed` is the dead-letter state: the row reached
 * the attempt ceiling and is retained for inspection/requeue.
 */
export const outbox_statuses = ["pending", "processing", "delivered", "failed"] as const;
export type OutboxStatus = (typeof outbox_statuses)[number];

/** Dead-letter rows (attempt ceiling reached, retained by design). */
export const outbox_dead_letter_status: OutboxStatus = "failed";
/** Backlog rows waiting to be claimed. */
export const outbox_pending_status: OutboxStatus = "pending";
/** Rows claimed by a worker right now. */
export const outbox_processing_status: OutboxStatus = "processing";
