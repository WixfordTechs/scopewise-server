import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ErrorCode, NotFoundError } from "@shared/errors/app.error.js";

/**
 * Turns unmatched routes into a 404 `AppError`.
 *
 * Registered after every router and before the error middleware, so unknown
 * paths produce the same JSON envelope as everything else instead of Express's
 * default HTML page.
 */
export class NotFoundMiddleware {
    public static handle(): RequestHandler {
        return (req: Request, _res: Response, next: NextFunction): void => {
            next(
                new NotFoundError(`Route ${req.method} ${req.path} not found`, {
                    code: ErrorCode.ROUTE_NOT_FOUND,
                }),
            );
        };
    }
}
