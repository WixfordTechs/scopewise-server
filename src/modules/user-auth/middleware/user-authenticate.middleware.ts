import type { NextFunction, Request, RequestHandler, Response } from "express";
import { RequestContextStore } from "@middleware/request-context.middleware.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { authFailureContextFromRequest, recordAuthFailure } from "@shared/security/auth-failure.js";
import {
    userSessionService,
    type UserSessionService,
} from "@modules/user-auth/services/user-session.service.js";

const bearerToken = (req: Request): string | undefined => {
    const [scheme, token] = req.header("authorization")?.split(" ") ?? [];
    return scheme?.toLowerCase() === "bearer" && token ? token : undefined;
};

/**
 * Authenticates a customer session.
 *
 * Failures are recorded as a bounded metric + structured log
 * ({@link recordAuthFailure}): audience, reason and route pattern only — never
 * the token, header, email or user id. Response semantics are unchanged.
 */
export const authenticateUser =
    (sessions: UserSessionService = userSessionService): RequestHandler =>
    async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
        const token = bearerToken(req);
        if (!token) {
            recordAuthFailure("user", "missing_token", authFailureContextFromRequest(req));
            return next(new UnauthorizedError("Authentication required"));
        }

        try {
            req.customer = await sessions.authenticate(token);
            RequestContextStore.setUserId(req.customer.id);
            next();
        } catch (err) {
            recordAuthFailure("user", "invalid_token", authFailureContextFromRequest(req));
            next(err);
        }
    };
