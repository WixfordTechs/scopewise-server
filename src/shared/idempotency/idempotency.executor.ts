import { randomUUID } from "node:crypto";
import mongoose, { type ClientSession } from "mongoose";
import { env } from "@config/env.js";
import {
    ConflictError,
    IdempotencyKeyReusedError,
    InternalServerError,
    ServiceUnavailableError,
} from "@shared/errors/app.error.js";
import { IdempotencyModel, type IdempotencyDoc } from "@shared/idempotency/idempotency.model.js";
import {
    fingerprintPayload,
    type IdempotencyScope,
} from "@shared/idempotency/idempotency.service.js";

/**
 * Idempotency executor v2 (R1; approved I1–I9/I11 with conditions — see docs/idempotency.md).
 *
 * THE INVARIANT: an idempotency record is created already `completed`, inside the SAME MongoDB transaction
 * that commits the business effect. There is no persisted `processing` or `failed` state, no lease, and no
 * "release on disconnect": a record exists if and only if its effect committed.
 *
 * Consequences (each proven by tests/db/idempotency-executor.db.test.ts, the HTTP wrapper tests and the
 * `pnpm test:db:spike` investigations):
 * - a failed/aborted attempt leaves nothing, so a retry simply executes;
 * - a client disconnect or HTTP timeout is NOT an input: the work continues and commits, and the retry replays;
 * - concurrent same-key requests race on the unique scope index (transient WriteConflict, then DuplicateKey):
 *   one winner, the rest replay — or get a bounded, retryable 409 while the winner is still in flight;
 * - an AMBIGUOUS commit (UnknownTransactionCommitResult) is resolved by a majority-read receipt lookup BEFORE
 *   any re-execution: receipt present => it committed (replay it); absent => safe to try again, because the
 *   unique key makes a still-open original conflict instead of duplicating;
 * - replay returns the stored response bytes verbatim; an over-large response aborts BEFORE commit.
 *
 * THIS EXECUTOR OWNS ITS RETRY LOOP. It deliberately does NOT use `withTransaction` (the project helper), whose
 * driver retry is unbounded and would let a lost race spin past the request timeout (spike B4a).
 *
 * `work` runs inside the transaction and may run more than once: it must be free of external side effects
 * (provider calls, mail, uploads). Class I operations (external provider) are NOT implemented here; they
 * commit a durable intent through this executor and call the provider from a worker (INV-8).
 *
 * Permanent business uniqueness (INV-6) is NOT provided by this executor and never depends on retention:
 * each financial operation must carry its own immutable, operation-specific unique key (see docs/idempotency.md).
 */

export const idempotency_retention_classes = ["standard", "financial"] as const;
export type IdempotencyRetentionClass = (typeof idempotency_retention_classes)[number];

/** P3 (provisional, owner-approved 2026-12-14): replay-retention windows, NOT duplicate-prevention guarantees. */
export const retention_ms: Readonly<Record<IdempotencyRetentionClass, number>> = {
    standard: 24 * 3_600_000,
    financial: 72 * 3_600_000,
};

/** Fingerprint algorithm registry. A record is always compared with the function of ITS OWN version. */
export const fingerprint_versions: Readonly<Record<number, (input: unknown) => string>> = {
    1: fingerprintPayload,
};
export const current_fingerprint_version = 1;

/** Only these response headers are stored and replayed. Cookies and credentials never are. */
export const replayable_header_names = ["location", "content-type"] as const;

export interface IdempotentResponse {
    readonly status: number;
    /** The exact bytes sent to the client (serialized JSON, or "" for an empty response). */
    readonly body: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly resourceRef?: { readonly type: string; readonly id: string };
}

export interface StoredResponse {
    readonly status: number;
    readonly body: string;
    readonly headers: Readonly<Record<string, string>>;
}

export interface ExecuteParams {
    readonly scope: IdempotencyScope;
    /** Everything that changes the business meaning of the request (hashed; never stored raw). */
    readonly fingerprintInput: unknown;
    readonly retentionClass: IdempotencyRetentionClass;
    readonly maxResponseBytes: number;
    readonly requestId?: string;
    /** Runs INSIDE the transaction; must not perform external side effects; may run more than once. */
    readonly work: (session: ClientSession) => Promise<IdempotentResponse>;
}

export interface ExecuteOutcome {
    readonly kind: "executed" | "replay";
    readonly response: StoredResponse;
    /** True when an ambiguous commit was resolved from the committed receipt. */
    readonly recoveredAfterAmbiguousCommit?: boolean;
}

export type TransactionRunner = <T>(fn: (session: ClientSession) => Promise<T>) => Promise<T>;

export type ExecutorEvent =
    | { readonly type: "executed" | "replayed" | "conflict_retry" | "infra_retry" }
    | { readonly type: "ambiguous_commit_recovered" | "ambiguous_commit_reexecute" }
    | { readonly type: "in_flight_budget_exhausted" | "unavailable" | "oversize" };

export interface ExecutorOptions {
    /** How long a request waits for an in-flight winner / a recovering database. MUST stay below REQUEST_TIMEOUT_MS. */
    readonly waitBudgetMs?: number;
    readonly now?: () => Date;
    /** Monotonic-ish millisecond clock for the wait budget. */
    readonly clock?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly runTransaction?: TransactionRunner;
    readonly maxCommitRetries?: number;
    readonly observer?: (event: ExecutorEvent) => void;
}

/** 409 — the same key is still being executed. Retry later with the SAME key. */
export class IdempotencyInFlightError extends ConflictError {
    public readonly retryAfterSeconds: number;
    constructor(retryAfterSeconds = 1) {
        super("A request with this Idempotency-Key is still in progress", {
            details: { retryAfterSeconds },
        });
        this.retryAfterSeconds = retryAfterSeconds;
    }
}

/** 503 — the database stayed unavailable for the whole wait budget. Retry later with the SAME key. */
export class IdempotencyUnavailableError extends ServiceUnavailableError {
    public readonly retryAfterSeconds: number;
    constructor(retryAfterSeconds = 1, options: { cause?: unknown } = {}) {
        super("The service could not complete the request; retry with the same Idempotency-Key", {
            details: { retryAfterSeconds },
            ...(options.cause !== undefined && { cause: options.cause }),
        });
        this.retryAfterSeconds = retryAfterSeconds;
    }
}

/** 500 — the response exceeded the operation's cap. Raised BEFORE commit: nothing was written. */
export class IdempotencyResponseTooLargeError extends InternalServerError {
    constructor(bytes: number, max: number) {
        super(`Idempotent response of ${bytes} bytes exceeds the ${max} byte cap`);
    }
}

/** Internal signal: the conditional takeover of an expired record lost a race. Treated as contention. */
class TakeoverLostError extends Error {
    public readonly code = 112;
    constructor() {
        super("idempotency record takeover lost a race");
    }
}

const labelsOf = (e: unknown): ReadonlySet<string> =>
    (e as { errorLabelSet?: ReadonlySet<string> }).errorLabelSet ?? new Set<string>();
const codeOf = (e: unknown): number | undefined => (e as { code?: number }).code;

const isAmbiguousCommit = (e: unknown): boolean =>
    labelsOf(e).has("UnknownTransactionCommitResult");
/** DuplicateKey on the scope index, or a write conflict: someone else holds / has committed this key. */
const isContention = (e: unknown): boolean => codeOf(e) === 11000 || codeOf(e) === 112;
const infra_codes: ReadonlySet<number> = new Set([
    6, 7, 89, 91, 189, 251, 9001, 10107, 11600, 11602, 13435, 13436,
]);
const isInfrastructure = (e: unknown): boolean => {
    const labels = labelsOf(e);
    if (labels.has("TransientTransactionError") || labels.has("RetryableWriteError")) return true;
    const name = (e as Error).name;
    if (
        name === "MongoNetworkError" ||
        name === "MongoServerSelectionError" ||
        name === "MongoNetworkTimeoutError"
    )
        return true;
    const code = codeOf(e);
    return code !== undefined && infra_codes.has(code);
};

const scopeFilter = (s: IdempotencyScope) => ({
    actorType: s.actorType,
    actorId: s.actorId,
    operationId: s.operationId,
    apiVersion: s.apiVersion,
    key: s.key,
});

const txOptions = { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } } as const;

/**
 * ONE transaction attempt; the caller owns retry, backoff and budget. Only the commit itself is retried (a
 * commit retry is idempotent on the server) when its result is unknown.
 */
export const transactionOnce: TransactionRunner = async (fn) => {
    const session = mongoose.connection.getClient().startSession();
    try {
        session.startTransaction(txOptions);
        const result = await fn(session);
        for (let commitTry = 0; ; commitTry += 1) {
            try {
                await session.commitTransaction();
                return result;
            } catch (e) {
                if (isAmbiguousCommit(e) && commitTry < 3) continue;
                throw e;
            }
        }
    } catch (e) {
        await session.abortTransaction().catch(() => undefined);
        throw e;
    } finally {
        await session.endSession().catch(() => undefined);
    }
};

const defaultWaitBudgetMs = (): number => Math.min(5_000, Math.floor(env.REQUEST_TIMEOUT_MS / 3));

const toStored = (doc: IdempotencyDoc): StoredResponse => ({
    status: doc.responseStatus ?? 200,
    body: doc.responseBody ?? "",
    headers: doc.responseHeaders ?? {},
});

const pickReplayableHeaders = (
    headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers ?? {})) {
        if ((replayable_header_names as readonly string[]).includes(name.toLowerCase()))
            out[name] = value;
    }
    return out;
};

export class IdempotencyExecutor {
    private readonly waitBudgetMs: number;
    private readonly now: () => Date;
    private readonly clock: () => number;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly runTransaction: TransactionRunner;
    private readonly observer: (event: ExecutorEvent) => void;

    constructor(options: ExecutorOptions = {}) {
        this.waitBudgetMs = options.waitBudgetMs ?? defaultWaitBudgetMs();
        this.now = options.now ?? (() => new Date());
        this.clock = options.clock ?? (() => Date.now());
        this.sleep = options.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
        this.runTransaction = options.runTransaction ?? transactionOnce;
        const observer = options.observer;
        this.observer = (event) => {
            try {
                observer?.(event);
            } catch {
                // observability must never affect correctness
            }
        };
    }

    public async execute(params: ExecuteParams): Promise<ExecuteOutcome> {
        const startedAt = this.clock();
        let lastFault: "contention" | "infrastructure" | undefined;
        let lastCause: unknown;

        for (let attempt = 0; ; attempt += 1) {
            const claimId = randomUUID();
            try {
                const now = this.now();
                const existing = await this.lookup(params.scope);
                if (existing && existing.expiresAt.getTime() > now.getTime()) {
                    return this.resolve(existing, params);
                }
                const response = await this.runTransaction((session) =>
                    this.attemptInTransaction(session, params, existing, claimId, now),
                );
                this.observer({ type: "executed" });
                return { kind: "executed", response };
            } catch (error) {
                if (isAmbiguousCommit(error)) {
                    // Resolve BEFORE any re-execution: majority-read the receipt.
                    const recovered = await this.recover(params, claimId).catch(() => null);
                    if (recovered) {
                        this.observer({ type: "ambiguous_commit_recovered" });
                        return recovered;
                    }
                    this.observer({ type: "ambiguous_commit_reexecute" });
                    lastFault = "infrastructure";
                    lastCause = error;
                } else if (isContention(error) || error instanceof TakeoverLostError) {
                    this.observer({ type: "conflict_retry" });
                    lastFault = "contention";
                } else if (isInfrastructure(error)) {
                    this.observer({ type: "infra_retry" });
                    lastFault = "infrastructure";
                    lastCause = error;
                } else {
                    throw error; // business/application error: nothing committed, nothing recorded
                }
            }

            if (this.clock() - startedAt >= this.waitBudgetMs) {
                const retryAfter = Math.max(1, Math.ceil(this.waitBudgetMs / 1000));
                if (lastFault !== "infrastructure") {
                    this.observer({ type: "in_flight_budget_exhausted" });
                    throw new IdempotencyInFlightError(retryAfter);
                }
                this.observer({ type: "unavailable" });
                throw new IdempotencyUnavailableError(retryAfter, { cause: lastCause });
            }
            const backoff =
                Math.min(200, 10 * 2 ** Math.min(attempt, 5)) + Math.floor(Math.random() * 15);
            await this.sleep(backoff);
        }
    }

    /** Majority read: only data that cannot be rolled back may decide replay or recovery. */
    private async lookup(scope: IdempotencyScope): Promise<IdempotencyDoc | null> {
        return IdempotencyModel.findOne(scopeFilter(scope))
            .readConcern("majority")
            .lean<IdempotencyDoc>()
            .exec();
    }

    private resolve(existing: IdempotencyDoc, params: ExecuteParams): ExecuteOutcome {
        if (
            existing.status !== "completed" ||
            existing.fpVersion === undefined ||
            existing.responseStatus === undefined
        ) {
            // A v1 record (pre-R1 contract): never replayed, never silently overwritten while unexpired.
            throw new ConflictError(
                "An earlier request with this Idempotency-Key cannot be replayed yet",
            );
        }
        const fingerprint = fingerprint_versions[existing.fpVersion];
        if (!fingerprint) {
            throw new InternalServerError(
                `Unknown idempotency fingerprint version ${existing.fpVersion}`,
            );
        }
        if (fingerprint(params.fingerprintInput) !== existing.payloadHash) {
            throw new IdempotencyKeyReusedError();
        }
        this.observer({ type: "replayed" });
        return { kind: "replay", response: toStored(existing) };
    }

    private async recover(params: ExecuteParams, claimId: string): Promise<ExecuteOutcome | null> {
        const existing = await this.lookup(params.scope);
        if (!existing || existing.expiresAt.getTime() <= this.now().getTime()) return null;
        if (existing.claimId === claimId && existing.status === "completed") {
            return {
                kind: "executed",
                response: toStored(existing),
                recoveredAfterAmbiguousCommit: true,
            };
        }
        return this.resolve(existing, params);
    }

    private async attemptInTransaction(
        session: ClientSession,
        params: ExecuteParams,
        existing: IdempotencyDoc | null,
        claimId: string,
        now: Date,
    ): Promise<StoredResponse> {
        const fields = {
            payloadHash: fingerprint_versions[current_fingerprint_version]!(
                params.fingerprintInput,
            ),
            fpVersion: current_fingerprint_version,
            claimId,
            status: "completed" as const,
            expiresAt: new Date(now.getTime() + retention_ms[params.retentionClass]),
            ...(params.requestId !== undefined && { requestId: params.requestId }),
        };

        // 1. Claim. The unique scope index decides the winner; a loser fails here, before any work.
        if (existing) {
            const taken = await IdempotencyModel.updateOne(
                { _id: existing._id, expiresAt: { $lte: now } },
                {
                    $set: fields,
                    $unset: {
                        responseStatus: "",
                        responseBody: "",
                        responseHeaders: "",
                        responseBytes: "",
                        resourceRef: "",
                    },
                },
                { session },
            ).exec();
            if (taken.matchedCount !== 1) throw new TakeoverLostError();
        } else {
            await IdempotencyModel.create([{ ...scopeFilter(params.scope), ...fields }], {
                session,
            });
        }

        // 2. Business work, in the same transaction.
        const result = await params.work(session);
        if (!Number.isInteger(result.status) || result.status < 200 || result.status > 299) {
            throw new InternalServerError("An idempotent operation may only record a 2xx response");
        }
        const bytes = Buffer.byteLength(result.body, "utf8");
        if (bytes > params.maxResponseBytes) {
            this.observer({ type: "oversize" });
            throw new IdempotencyResponseTooLargeError(bytes, params.maxResponseBytes);
        }

        // 3. Seal: the response is stored in the same transaction as the effect.
        const headers = pickReplayableHeaders(result.headers);
        const sealed = await IdempotencyModel.updateOne(
            { ...scopeFilter(params.scope), claimId },
            {
                $set: {
                    responseStatus: result.status,
                    responseBody: result.body,
                    responseBytes: bytes,
                    responseHeaders: headers,
                    ...(result.resourceRef !== undefined && { resourceRef: result.resourceRef }),
                },
            },
            { session },
        ).exec();
        if (sealed.matchedCount !== 1)
            throw new InternalServerError("Idempotency record vanished inside its own transaction");

        return { status: result.status, body: result.body, headers };
    }
}

export const idempotencyExecutor = new IdempotencyExecutor();
