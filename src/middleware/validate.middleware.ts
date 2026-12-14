import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ZodType } from "zod";

/**
 * Boundary validation for request parts, used where the approved middleware order matters.
 *
 * Idempotent commands must be mounted **after** validation (Part H I9:
 * authn → authz → rate limit → validation → idempotency → handler), because the idempotency
 * fingerprint is built from the validated body: two requests that differ only in keys the schema
 * strips must fingerprint the same, and a rejected body must never claim a key.
 *
 * A `ZodError` is thrown to the error middleware, which already normalises it to
 * `VALIDATION_FAILED` with field errors — no second error shape is introduced here.
 */
export const validateBody = (schema: ZodType): RequestHandler => {
    return (req: Request, _res: Response, next: NextFunction): void => {
        const parsed = schema.parse(req.body);
        req.body = parsed;
        next();
    };
};

export const validateQuery = (schema: ZodType): RequestHandler => {
    return (req: Request, _res: Response, next: NextFunction): void => {
        const parsed = schema.parse(req.query);
        req.query = parsed as Request["query"];
        next();
    };
};
