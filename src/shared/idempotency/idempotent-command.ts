import type { ClientSession } from "mongoose";
import type { Request, RequestHandler, Response } from "express";
import { getRequestId } from "@middleware/request-context.middleware.js";
import {
    BadRequestError,
    IdempotencyKeyRequiredError,
    UnauthorizedError,
} from "@shared/errors/app.error.js";
import {
    IdempotencyInFlightError,
    IdempotencyUnavailableError,
    idempotencyExecutor,
    type IdempotencyExecutor,
    type IdempotencyRetentionClass,
    type IdempotentResponse,
    type StoredResponse,
} from "@shared/idempotency/idempotency.executor.js";
import type { IdempotencyScope } from "@shared/idempotency/idempotency.service.js";

/**
 * Route wrapper for a Class T (transactional) idempotent COMMAND — approved architecture I1–I9.
 *
 * Mount it AFTER the authentication, authorization and body-validation middleware of the route:
 *
 *     router.post("/x", requireBff(), authenticate(), requirePermission("p"), validateBody, idempotentCommand(...))
 *
 * so the approved ordering holds — authn → authz → rate limit → validation → idempotency → handler — and
 * authorization is evaluated again on EVERY retry (a replay never bypasses a current authorization failure).
 *
 * What the wrapper does, in order, before anything is claimed or written:
 *  1. derive the actor from server session context only (never client input);
 *  2. reject any undeclared query parameter (400) and canonicalize the declared ones;
 *  3. require a well-formed `Idempotency-Key` (400 IDEMPOTENCY_KEY_REQUIRED);
 *  4. build the fingerprint input: method + operation id + path params + body + declared query.
 * Then it runs the handler inside the executor's transaction and answers with the exact stored bytes. A
 * replay adds `Idempotent-Replayed: true`. Success responses use the standard envelope, so commands return
 * compact receipts (P5) and clients fetch details with GET.
 *
 * Not for: operations that return one-time secrets, unauthenticated routes, streams/files, redirects, or
 * external-provider calls (Class I) — those are registry exclusions / a later task, not wrapped here.
 */

export const default_max_response_bytes = 64 * 1024;
export const hard_max_response_bytes = 256 * 1024;

/** Validates and canonicalizes one declared query parameter. Return `undefined` for "same as absent". */
export type QueryCanonicalizer = (value: string | undefined) => string | undefined;

/** `?flag=true|false`; `false` is canonically the same as absent. Anything else is a 400. */
export const booleanFlagQuery: QueryCanonicalizer = (value) => {
    if (value === undefined || value === "false") return undefined;
    if (value === "true") return "true";
    throw new BadRequestError("Query parameter must be true or false");
};

export interface IdempotentCommandDescriptor {
    /** Stable operation id; never reused for different semantics. */
    readonly operationId: string;
    readonly apiVersion?: string;
    readonly retentionClass: IdempotencyRetentionClass;
    readonly maxResponseBytes?: number;
    /** Query parameters that change the business meaning. Everything else is rejected with 400. */
    readonly semanticQuery?: Readonly<Record<string, QueryCanonicalizer>>;
    /**
     * REQUIRED. How duplicates are prevented permanently, independent of replay retention (unique index,
     * compare-and-set on `version`, immutable business key …). Free text for reviewers; empty is rejected.
     */
    readonly domainGuard: string;
}

export interface CommandContext {
    readonly req: Request;
    readonly res: Response;
    /** The transaction session: every business write belongs on it. */
    readonly session: ClientSession;
    readonly key: string;
}

export interface CommandResult {
    /** 2xx only. */
    readonly status: number;
    readonly message?: string;
    readonly data?: unknown;
    /** Only `Location` (and `Content-Type`) are stored/replayed; anything else is dropped. */
    readonly headers?: Readonly<Record<string, string>>;
    readonly resourceRef?: { readonly type: string; readonly id: string };
}

export type CommandHandler = (context: CommandContext) => Promise<CommandResult>;

const key_pattern = /^[\x21-\x7e]{1,64}$/; // printable ASCII, no whitespace, 1–64 chars

const assertDescriptor = (d: IdempotentCommandDescriptor): void => {
    if (!d.operationId.trim() || d.operationId.length > 128)
        throw new RangeError("operationId must be 1–128 chars");
    if (!d.domainGuard.trim())
        throw new RangeError(`operation ${d.operationId}: domainGuard is required`);
    const max = d.maxResponseBytes ?? default_max_response_bytes;
    if (!Number.isInteger(max) || max < 1 || max > hard_max_response_bytes) {
        throw new RangeError(
            `operation ${d.operationId}: maxResponseBytes must be 1–${hard_max_response_bytes}`,
        );
    }
    for (const name of Object.keys(d.semanticQuery ?? {})) {
        if (!name.trim())
            throw new RangeError(`operation ${d.operationId}: empty semanticQuery name`);
    }
};

const actorOf = (req: Request): Pick<IdempotencyScope, "actorType" | "actorId"> => {
    if (req.staff) return { actorType: "staff", actorId: req.staff.id };
    if (req.customer) return { actorType: "user", actorId: req.customer.id };
    throw new UnauthorizedError("Authentication required");
};

const canonicalQuery = (
    req: Request,
    declared: Readonly<Record<string, QueryCanonicalizer>>,
): Record<string, string> => {
    for (const [name, value] of Object.entries(req.query)) {
        if (!Object.hasOwn(declared, name))
            throw new BadRequestError(`Unknown query parameter: ${name}`);
        if (typeof value !== "string")
            throw new BadRequestError(`Query parameter ${name} must be a single value`);
    }
    const out: Record<string, string> = {};
    for (const name of Object.keys(declared).sort()) {
        const raw = req.query[name];
        const canonical = declared[name]!(typeof raw === "string" ? raw : undefined);
        if (canonical !== undefined) out[name] = canonical;
    }
    return out;
};

const sendStored = (res: Response, stored: StoredResponse, replay: boolean): void => {
    // After a request timeout the response is already gone: a late write must be ignored, not thrown.
    if (res.headersSent) return;
    res.status(stored.status);
    for (const [name, value] of Object.entries(stored.headers)) res.setHeader(name, value);
    if (replay) res.setHeader("Idempotent-Replayed", "true");
    res.send(stored.body);
};

export const idempotentCommand = (
    descriptor: IdempotentCommandDescriptor,
    handler: CommandHandler,
    options: { readonly executor?: IdempotencyExecutor } = {},
): RequestHandler => {
    assertDescriptor(descriptor);
    const executor = options.executor ?? idempotencyExecutor;
    const declaredQuery = descriptor.semanticQuery ?? {};
    const maxResponseBytes = descriptor.maxResponseBytes ?? default_max_response_bytes;
    const apiVersion = descriptor.apiVersion ?? "v1";

    return async (req: Request, res: Response): Promise<void> => {
        const actor = actorOf(req);
        const query = canonicalQuery(req, declaredQuery);
        const key = req.header("idempotency-key");
        if (!key || !key_pattern.test(key)) throw new IdempotencyKeyRequiredError();

        const requestId = getRequestId(res);
        try {
            const outcome = await executor.execute({
                scope: { ...actor, operationId: descriptor.operationId, apiVersion, key },
                fingerprintInput: {
                    method: req.method,
                    operation: descriptor.operationId,
                    params: req.params ?? {},
                    body: (req.body as unknown) ?? null,
                    query,
                },
                retentionClass: descriptor.retentionClass,
                maxResponseBytes,
                ...(requestId !== undefined && { requestId }),
                work: async (session): Promise<IdempotentResponse> => {
                    const result = await handler({ req, res, session, key });
                    const empty = result.status === 204;
                    const body = empty
                        ? ""
                        : JSON.stringify({
                              success: true,
                              statusCode: result.status,
                              message: result.message ?? "Success",
                              data: result.data,
                              ...(requestId !== undefined && { requestId }),
                          });
                    return {
                        status: result.status,
                        body,
                        headers: {
                            ...(!empty && { "Content-Type": "application/json; charset=utf-8" }),
                            ...result.headers,
                        },
                        ...(result.resourceRef !== undefined && {
                            resourceRef: result.resourceRef,
                        }),
                    };
                },
            });
            sendStored(res, outcome.response, outcome.kind === "replay");
        } catch (error) {
            if (
                (error instanceof IdempotencyInFlightError ||
                    error instanceof IdempotencyUnavailableError) &&
                !res.headersSent
            ) {
                res.setHeader("Retry-After", String(error.retryAfterSeconds));
            }
            throw error;
        }
    };
};
