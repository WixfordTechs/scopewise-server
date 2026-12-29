import type { ErrorRequestHandler, Request, Response } from "express";
import { ErrorNormalizer, type NormalizedError } from "@shared/errors/error.normalizer.js";
import type { ErrorEnvelope } from "@shared/errors/app.error.js";
import { reportUnexpectedError } from "@shared/errors/error-reporter.js";
import { env } from "@config/env.js";
import { logger } from "@utils/logger.js";
import { getRequestId } from "@middleware/request-context.middleware.js";

/**
 * Converts any thrown value into the standard JSON error envelope.
 *
 * Responsibilities, in order:
 *  1. delegate classification to {@link ErrorNormalizer};
 *  2. log — full detail for 5xx, terse for 4xx;
 *  3. respond — never leak internals, never double-send.
 *
 * Express identifies error handlers by their **four** parameters, so all four
 * must be declared even though `next` is only used after headers are sent.
 */
export class ErrorMiddleware {
    /** Express error handler. Must be registered last. */
    public static handle(): ErrorRequestHandler {
        return (err: unknown, req: Request, res: Response, _next): void => {
            const normalized = ErrorNormalizer.normalize(err);
            const requestId = getRequestId(res);

            ErrorMiddleware.log(normalized, req, requestId);

            // Response already started (e.g. stream failure): nothing sane to do
            // but destroy the socket so the client notices a truncated body.
            if (res.headersSent) {
                res.end();
                return;
            }

            const body: ErrorEnvelope = {
                success: false,
                error: {
                    code: normalized.code,
                    message: normalized.message,
                    ...(requestId && { requestId }),
                    ...(normalized.errors && { errors: normalized.errors }),
                    // `details` is opt-in per error and only for 4xx.
                    ...(normalized.details !== undefined &&
                        normalized.statusCode < 500 && { details: normalized.details }),
                },
            };

            res.status(normalized.statusCode).json(body);
        };
    }

    private static log(
        normalized: NormalizedError,
        req: Request,
        requestId: string | undefined,
    ): void {
        const context = {
            requestId,
            method: req.method,
            path: req.originalUrl,
            statusCode: normalized.statusCode,
            code: normalized.code,
        };

        if (normalized.isUnexpected) {
            // Bugs and dependency failures: full stack + cause, error level.
            logger.error({ ...context, err: normalized.cause }, "Unhandled request error");
            const matched = req.route as { path?: unknown } | undefined;
            reportUnexpectedError({
                code: normalized.code,
                statusCode: normalized.statusCode,
                requestId,
                method: req.method,
                route: typeof matched?.path === "string" ? matched.path : "(unmatched)",
                environment: env.NODE_ENV,
                occurredAt: new Date().toISOString(),
            });
            return;
        }

        // Client mistakes are expected noise: debug level, no stack.
        logger.debug(
            {
                ...context,
                ...(normalized.errors && { errors: normalized.errors }),
            },
            "Request failed",
        );
    }
}
