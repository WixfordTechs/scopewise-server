import { createHash } from "node:crypto";
import { Types, type ClientSession } from "mongoose";
import {
    IdempotencyModel,
    type IdempotencyActorType,
    type IdempotencyDoc,
} from "@shared/idempotency/idempotency.model.js";
import { withTransaction } from "@shared/database/transaction.js";

export interface IdempotencyScope {
    readonly actorType: IdempotencyActorType;
    readonly actorId: string;
    readonly operationId: string;
    readonly apiVersion: string;
    readonly key: string;
}

export type ClaimResult =
    | { readonly kind: "claimed"; readonly recordId: string }
    | { readonly kind: "replay"; readonly status: number; readonly body: string | undefined }
    | { readonly kind: "in_progress" }
    | { readonly kind: "payload_mismatch" };

const duplicate_key_code = 11000;

/**
 * Canonical payload fingerprint: SHA-256 over a stable JSON encoding
 * (object keys sorted recursively). Only the hash is ever persisted —
 * request bodies routinely contain secrets that must not be stored.
 */
export const fingerprintPayload = (value: unknown): string => {
    const canonical = (input: unknown): unknown => {
        if (Array.isArray(input)) return input.map(canonical);
        if (input !== null && typeof input === "object") {
            return Object.fromEntries(
                Object.entries(input as Record<string, unknown>)
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([k, v]) => [k, canonical(v)]),
            );
        }
        return input;
    };
    return createHash("sha256")
        .update(JSON.stringify(canonical(value)))
        .digest("hex");
};

const scopeFilter = (scope: IdempotencyScope) => ({
    actorType: scope.actorType,
    actorId: scope.actorId,
    operationId: scope.operationId,
    apiVersion: scope.apiVersion,
    key: scope.key,
});

/**
 * Idempotency storage service (M2-T05 infrastructure).
 *
 * Concurrency/expiry design (the semantics approved later plug into
 * these primitives; nothing here decides operation scope or replay
 * policy on its own):
 *
 * - **Claim** inserts under the unique scope index. Exactly one
 *   concurrent caller wins; losers get `in_progress` (or replay/mismatch
 *   once a completed record exists) — the business operation can never
 *   execute twice for one key.
 * - **Expiry is checked by the application, never delegated to TTL.**
 *   MongoDB's TTL monitor deletion is asynchronous with no timing
 *   guarantee, so an expired record may still exist. On duplicate-key,
 *   an expired record is replaced with a conditional
 *   `findOneAndUpdate({_id, expiresAt <= now, payloadHash})` — only one
 *   racer can win that update; the loser re-reads and resolves against
 *   the fresh record. The unique index is never dropped.
 * - **Atomicity:** when a business write joins the claim,
 *   {@link claimInTransaction} runs claim + caller work in one
 *   `withTransaction`; a rollback removes both. Duplicate-key inside a
 *   transaction aborts it (MongoDB semantics) — callers must claim in
 *   the transaction and treat the abort as "lost the race", never
 *   retry business writes outside the transaction.
 *
 * Response storage warning: `complete()` persists status+body for a
 * future replay decision. Never store one-time secrets (tokens,
 * recovery codes) in `responseBody` — operations that mint secrets
 * must be excluded from required-key scope when semantics are approved.
 */
export class IdempotencyService {
    /** Default retention used until N-DATA-01c sets the real window. */
    public static readonly default_retention_ms = 24 * 3_600_000;

    private static expiresAtFrom(now: Date, retentionMs: number): Date {
        return new Date(now.getTime() + retentionMs);
    }

    /**
     * Claims a key outside any caller transaction.
     * `now` is injectable for deterministic expiry tests.
     */
    public async claim(
        scope: IdempotencyScope,
        payload: unknown,
        options: { readonly now?: Date; readonly retentionMs?: number } = {},
    ): Promise<ClaimResult> {
        const now = options.now ?? new Date();
        const retentionMs = options.retentionMs ?? IdempotencyService.default_retention_ms;
        const payloadHash = fingerprintPayload(payload);

        try {
            const created = await IdempotencyModel.create({
                ...scopeFilter(scope),
                payloadHash,
                status: "processing",
                expiresAt: IdempotencyService.expiresAtFrom(now, retentionMs),
            });
            return { kind: "claimed", recordId: created._id.toString() };
        } catch (err) {
            if ((err as { code?: unknown }).code !== duplicate_key_code) throw err;
        }

        return IdempotencyService.resolveExisting(scope, payloadHash, now, retentionMs);
    }

    /**
     * Claims a key inside the caller's transaction together with the
     * business work. If the claim loses the race the whole transaction
     * aborts (including any business writes the callback attempted) —
     * the callback must therefore claim *first* and only then write.
     * Returns the same outcomes as {@link claim} for the non-race cases;
     * a uniqueness conflict surfaces as `in_progress`/replay on re-read
     * after the abort (callers should use {@link claim} outside explicit
     * transactions unless the race semantics are acceptable).
     */
    public async claimInTransaction<T>(
        scope: IdempotencyScope,
        payload: unknown,
        work: (session: ClientSession) => Promise<T>,
        options: { readonly now?: Date; readonly retentionMs?: number } = {},
    ): Promise<{ readonly kind: "executed"; readonly value: T } | ClaimResult> {
        const now = options.now ?? new Date();
        const retentionMs = options.retentionMs ?? IdempotencyService.default_retention_ms;
        const payloadHash = fingerprintPayload(payload);

        try {
            const value = await withTransaction(async (session) => {
                await IdempotencyModel.create(
                    [
                        {
                            ...scopeFilter(scope),
                            payloadHash,
                            status: "processing",
                            expiresAt: IdempotencyService.expiresAtFrom(now, retentionMs),
                        },
                    ],
                    { session },
                );
                return work(session);
            });
            return { kind: "executed", value };
        } catch (err) {
            if ((err as { code?: unknown }).code === duplicate_key_code) {
                const resolved = await IdempotencyService.resolveExisting(
                    scope,
                    payloadHash,
                    now,
                    retentionMs,
                );
                return resolved;
            }
            throw err;
        }
    }

    private static async resolveExisting(
        scope: IdempotencyScope,
        payloadHash: string,
        now: Date,
        retentionMs: number,
    ): Promise<ClaimResult> {
        const existing = await IdempotencyModel.findOne(scopeFilter(scope)).exec();
        if (!existing) return { kind: "in_progress" };

        if (existing.expiresAt > now) {
            return IdempotencyService.basedOn(existing, payloadHash);
        }

        // Expired but not yet TTL-deleted: atomically replace it. The
        // payloadHash condition means a same-payload expired record is
        // also replaced (expiry wins over replay) — one winner total.
        const replaced = await IdempotencyModel.findOneAndUpdate(
            { _id: existing._id, expiresAt: { $lte: now }, payloadHash: existing.payloadHash },
            {
                $set: {
                    payloadHash,
                    status: "processing",
                    responseStatus: undefined,
                    responseBody: undefined,
                    expiresAt: IdempotencyService.expiresAtFrom(now, retentionMs),
                    updatedAt: now,
                },
            },
            { returnDocument: "after" },
        ).exec();

        if (replaced) return { kind: "claimed", recordId: replaced._id.toString() };

        // Lost the replacement race — resolve against the fresh record.
        const fresh = await IdempotencyModel.findById(existing._id).exec();
        if (!fresh || fresh.expiresAt <= now) return { kind: "in_progress" };
        return IdempotencyService.basedOn(fresh, payloadHash);
    }

    private static basedOn(record: IdempotencyDoc, payloadHash: string): ClaimResult {
        if (record.payloadHash !== payloadHash) return { kind: "payload_mismatch" };
        if (record.status === "completed") {
            return {
                kind: "replay",
                status: record.responseStatus ?? 200,
                body: record.responseBody,
            };
        }
        return { kind: "in_progress" };
    }

    /** Marks a claimed record completed with its response (see storage warning). */
    public async complete(
        recordId: string,
        response: { readonly status: number; readonly body?: string },
    ): Promise<void> {
        if (!Types.ObjectId.isValid(recordId)) return;
        await IdempotencyModel.updateOne(
            { _id: recordId },
            {
                $set: {
                    status: "completed",
                    responseStatus: response.status,
                    ...(response.body !== undefined && { responseBody: response.body }),
                },
            },
        ).exec();
    }

    /** Marks a claimed record failed (business operation errored). */
    public async fail(recordId: string): Promise<void> {
        if (!Types.ObjectId.isValid(recordId)) return;
        await IdempotencyModel.updateOne({ _id: recordId }, { $set: { status: "failed" } }).exec();
    }

    /** Reads a record by scope (tests/diagnostics; never by client key alone). */
    public async find(scope: IdempotencyScope): Promise<IdempotencyDoc | null> {
        return IdempotencyModel.findOne(scopeFilter(scope)).exec();
    }
}

export const idempotencyService = new IdempotencyService();
