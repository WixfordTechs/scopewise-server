import { Schema, model, type Types } from "mongoose";

/**
 * One idempotency record (M2-T05 infrastructure).
 *
 * Semantics are NOT locked in by this schema alone: which operations
 * require a key, replay behavior, retention duration and error contract
 * still need owner approval (N-DATA-01c). What this model fixes is the
 * storage shape that any approved semantics will need:
 *
 * - scope tuple `(actorType, actorId, operationId, apiVersion, key)` is
 *   unique, so two actors (or two API versions) can never collide;
 * - only a payload *hash* is stored (never the raw request body, which
 *   may contain secrets);
 * - completed responses store status + body for a *future* replay
 *   decision — callers must not store one-time secrets here (see the
 *   service's allowlist warning);
 * - `expiresAt` carries a TTL index as a cleanup backstop only.
 *   MongoDB TTL deletion is asynchronous and must never be relied on
 *   for correctness: the service checks expiry itself and replaces
 *   expired records atomically.
 */
export const idempotency_actor_types = ["staff", "user", "system"] as const;
export type IdempotencyActorType = (typeof idempotency_actor_types)[number];

export const idempotency_statuses = ["processing", "completed", "failed"] as const;
export type IdempotencyStatus = (typeof idempotency_statuses)[number];

export interface IdempotencyDoc {
    readonly _id: Types.ObjectId;
    actorType: IdempotencyActorType;
    actorId: string;
    operationId: string;
    apiVersion: string;
    key: string;
    payloadHash: string;
    /** Per-attempt id: completion is conditional on it (see service). */
    claimId?: string;
    status: IdempotencyStatus;
    responseStatus?: number;
    responseBody?: string;
    /**
     * v2 executor fields (R1). v2 records are created already `completed`
     * inside the transaction that commits the effect; v1 records have no
     * `fpVersion` and are never replayed by the v2 executor.
     */
    fpVersion?: number;
    /** Allow-listed response headers only (`Location`, `Content-Type`); never cookies or credentials. */
    responseHeaders?: Record<string, string>;
    responseBytes?: number;
    /** The created/affected entity, for support and tests. Never a ledger identifier. */
    resourceRef?: { type: string; id: string };
    /** Request id of the ORIGINAL execution (support correlation). */
    requestId?: string;
    expiresAt: Date;
    createdAt: Date;
    updatedAt: Date;
}

const idempotencySchema = new Schema<IdempotencyDoc>(
    {
        actorType: { type: String, enum: idempotency_actor_types, required: true },
        actorId: { type: String, required: true, trim: true, maxlength: 128 },
        operationId: { type: String, required: true, trim: true, maxlength: 128 },
        apiVersion: { type: String, required: true, trim: true, maxlength: 16 },
        key: { type: String, required: true, trim: true, maxlength: 64 },
        payloadHash: { type: String, required: true, maxlength: 128 },
        claimId: { type: String, maxlength: 64 },
        status: { type: String, enum: idempotency_statuses, required: true, default: "processing" },
        responseStatus: Number,
        responseBody: String,
        fpVersion: { type: Number, min: 1 },
        responseHeaders: { type: Schema.Types.Mixed },
        responseBytes: { type: Number, min: 0 },
        resourceRef: {
            type: new Schema({ type: String, id: String }, { _id: false }),
            required: false,
        },
        requestId: { type: String, maxlength: 128 },
        expiresAt: { type: Date, required: true },
    },
    { collection: "idempotency_records", timestamps: true, versionKey: false },
);

// The scope guarantee: one record per (actor, operation, version, key).
idempotencySchema.index(
    { actorType: 1, actorId: 1, operationId: 1, apiVersion: 1, key: 1 },
    { unique: true },
);
// Cleanup backstop only — expiry correctness lives in the service.
idempotencySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const IdempotencyModel = model<IdempotencyDoc>("IdempotencyRecord", idempotencySchema);
