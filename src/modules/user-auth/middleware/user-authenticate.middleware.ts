import type { NextFunction, Request, RequestHandler, Response } from "express";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { RequestContextStore } from "@middleware/request-context.middleware.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import {
    userSessionService,
    type UserSessionService,
} from "@modules/user-auth/services/user-session.service.js";

const bearerToken = (req: Request): string | undefined => {
    const [scheme, token] = req.header("authorization")?.split(" ") ?? [];
    return scheme?.toLowerCase() === "bearer" && token ? token : undefined;
};

export const authenticateUser =
    (sessions: UserSessionService = userSessionService): RequestHandler =>
    async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
        const token = bearerToken(req);
        if (!token) {
            MetricsRegistry.get().authFailuresTotal.inc({
                audience: "user",
                reason: "missing_token",
            });
            return next(new UnauthorizedError("Authentication required"));
        }

        try {
            req.customer = await sessions.authenticate(token);
            RequestContextStore.setUserId(req.customer.id);
            next();
        } catch (err) {
            MetricsRegistry.get().authFailuresTotal.inc({
                audience: "user",
                reason: "invalid_token",
            });
            next(err);
        }
    };
