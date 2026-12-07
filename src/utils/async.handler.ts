import type { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * A request handler whose body may be asynchronous.
 *
 * Express 5 already forwards rejected promises to the error middleware, so this
 * wrapper is not *required* — but it pins the `RequestHandler` type so route
 * registrations stay type-checked, and it makes the contract explicit.
 */
export type AsyncRequestHandler<Req extends Request = Request, Res extends Response = Response> = (
    req: Req,
    res: Res,
    next: NextFunction,
) => Promise<unknown>;

/**
 * Adapts an async handler to Express's `RequestHandler` signature.
 *
 * Errors are forwarded with `next(err)`; because Express 5 handles rejections
 * natively this is belt-and-braces, and it keeps behaviour identical if the
 * project is ever pinned to Express 4.
 *
 * @example
 * router.get("/", asyncHandler(async (req, res) => { ... }));
 */
export const asyncHandler =
    <Req extends Request = Request, Res extends Response = Response>(
        handler: AsyncRequestHandler<Req, Res>,
    ): RequestHandler =>
    (req, res, next): void => {
        handler(req as Req, res as Res, next).catch(next);
    };
