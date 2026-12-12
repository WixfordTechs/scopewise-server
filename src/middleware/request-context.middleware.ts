import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { logger, type Logger } from "@utils/logger.js";

/** Per-request data propagated through the whole async call chain. */
export interface RequestContext {
    readonly requestId: string;
    readonly startedAt: number;
    userId?: string;
    client?: { readonly ip: string; readonly userAgent?: string };
}

/** Header used to accept a caller-supplied correlation id. */
const requestIdHeader = "x-request-id";
/** Safe subset of a caller-supplied id: no whitespace, bounded length. */
const requestIdPattern = /^[\w.-]{8,128}$/;
/** Response header echoing the id so clients can quote it in bug reports. */
const responseIdHeader = "X-Request-Id";

/**
 * Request-scoped storage built on `AsyncLocalStorage`.
 *
 * Lets any service or repository read the current request id/user without
 * threading them through every function signature.
 */
export class RequestContextStore {
    private static readonly storage = new AsyncLocalStorage<RequestContext>();

    /** Current context, or `undefined` outside a request. */
    public static get(): RequestContext | undefined {
        return RequestContextStore.storage.getStore();
    }

    /** Run `fn` with `context` bound. */
    public static run<T>(context: RequestContext, fn: () => T): T {
        return RequestContextStore.storage.run(context, fn);
    }

    /** Mutate the current context (e.g. after authentication). */
    public static setUserId(userId: string): void {
        const context = RequestContextStore.storage.getStore();
        if (context) context.userId = userId;
    }

    /** Records where the request came from, for audit trails. */
    public static setClient(client: { readonly ip: string; readonly userAgent?: string }): void {
        const context = RequestContextStore.storage.getStore();
        if (context) context.client = client;
    }
}

/**
 * Resolves the request id: reuse a well-formed inbound header, else generate one.
 *
 * Accepting caller ids makes cross-service tracing possible; validating the
 * format stops header injection and log-spoofing.
 */
const resolveRequestId = (req: Request): string => {
    const inbound = req.header(requestIdHeader);
    if (inbound && requestIdPattern.test(inbound)) return inbound;
    return randomUUID();
};

/**
 * Binds a {@link RequestContext} to the request lifecycle.
 *
 * Must run early — before logging/error middleware need the id.
 */
export class RequestContextMiddleware {
    public static handle(): RequestHandler {
        return (req: Request, res: Response, next: NextFunction): void => {
            const context: RequestContext = {
                requestId: resolveRequestId(req),
                startedAt: Date.now(),
            };

            res.setHeader(responseIdHeader, context.requestId);

            RequestContextStore.run(context, () => {
                next();
            });
        };
    }
}

/** Request id for the current request, or `undefined` outside one. */
export const getRequestId = (res?: Response): string | undefined =>
    RequestContextStore.get()?.requestId ?? res?.getHeader(responseIdHeader)?.toString();

/**
 * Logger bound to the current request.
 *
 * Every line it emits carries `requestId` (and `userId` once authenticated), so
 * a single id is enough to reconstruct a request across services.
 *
 * @example
 * reqLogger().info({ orderId }, "order created");
 */
export const reqLogger = (): Logger => {
    const context = RequestContextStore.get();
    return context
        ? logger.child({
              requestId: context.requestId,
              ...(context.userId && { userId: context.userId }),
          })
        : logger;
};
