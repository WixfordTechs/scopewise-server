import type { NextFunction, Request, RequestHandler, Response } from "express";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { RequestContextStore } from "@middleware/request-context.middleware.js";
import { ForbiddenError, UnauthorizedError } from "@shared/errors/app.error.js";
import type { StaffPermission } from "@modules/staff-auth/constants/staff-auth.constants.js";
import {
    staffSessionService,
    type StaffSessionService,
} from "@modules/staff-auth/services/staff-session.service.js";

const bearerToken = (req: Request): string | undefined => {
    const [scheme, token] = req.header("authorization")?.split(" ") ?? [];
    return scheme?.toLowerCase() === "bearer" && token ? token : undefined;
};

export const authenticateStaff =
    (sessions: StaffSessionService = staffSessionService): RequestHandler =>
    async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
        const token = bearerToken(req);
        if (!token) {
            MetricsRegistry.get().authFailuresTotal.inc({
                audience: "staff",
                reason: "missing_token",
            });
            return next(new UnauthorizedError("Authentication required"));
        }

        try {
            req.staff = await sessions.authenticate(token);
            RequestContextStore.setUserId(req.staff.id);
            next();
        } catch (err) {
            MetricsRegistry.get().authFailuresTotal.inc({
                audience: "staff",
                reason: "invalid_token",
            });
            next(err);
        }
    };

/** Default-deny: every listed permission must be held. */
export const requirePermission =
    (...required: readonly StaffPermission[]): RequestHandler =>
    (req: Request, _res: Response, next: NextFunction): void => {
        if (!req.staff) {
            MetricsRegistry.get().authFailuresTotal.inc({
                audience: "staff",
                reason: "missing_token",
            });
            return next(new UnauthorizedError("Authentication required"));
        }
        const granted = req.staff.permissions;
        if (
            required.length === 0 ||
            !required.every((permission) => granted.includes(permission))
        ) {
            MetricsRegistry.get().authFailuresTotal.inc({ audience: "staff", reason: "forbidden" });
            return next(new ForbiddenError("You do not have permission to do this"));
        }
        next();
    };
