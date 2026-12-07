import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ErrorCode, ServiceUnavailableError } from "@shared/errors/app.error.js";

/**
 * Enforces a wall-clock budget per request.
 *
 * Without this, a slow dependency can hold a socket until Node's
 * `requestTimeout` (30s) fires, long after the client gave up. Failing fast
 * with a 503 frees the event loop and gives the caller an actionable answer.
 */
export class RequestTimeoutMiddleware {
    private readonly timeoutMs: number;

    constructor(timeoutMs: number) {
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw new RangeError("timeoutMs must be a positive finite number");
        }
        this.timeoutMs = timeoutMs;
    }

    public handle(): RequestHandler {
        return (req: Request, res: Response, next: NextFunction): void => {
            const timer = setTimeout(() => {
                if (res.headersSent) return;
                next(
                    new ServiceUnavailableError(`Request exceeded ${this.timeoutMs}ms budget`, {
                        code: ErrorCode.REQUEST_TIMEOUT,
                    }),
                );
            }, this.timeoutMs);

            // Do not keep the event loop alive on account of this timer.
            timer.unref();

            const clear = (): void => {
                clearTimeout(timer);
            };
            res.once("finish", clear);
            res.once("close", clear);

            next();
        };
    }
}
