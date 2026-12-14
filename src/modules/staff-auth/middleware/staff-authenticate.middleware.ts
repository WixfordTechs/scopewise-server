import type { NextFunction, Request, RequestHandler, Response } from "express";
import { RequestContextStore } from "@middleware/request-context.middleware.js";
import { ForbiddenError, UnauthorizedError } from "@shared/errors/app.error.js";
import type { StaffPermission } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { authFailureContextFromRequest, recordAuthFailure } from "@shared/security/auth-failure.js";
import {
    staffSessionService,
    type StaffSessionService,
} from "@modules/staff-auth/services/staff-session.service.js";

const bearerToken = (req: Request): string | undefined => {
    const [scheme, token] = req.header("authorization")?.split(" ") ?? [];
    return scheme?.toLowerCase() === "bearer" && token ? token : undefined;
};

/**
 * Authenticates a staff session.
 *
 * Failures are recorded as a bounded metric + structured log
 * ({@link recordAuthFailure}): audience, reason and route pattern only — never
 * the token, header, email or staff id. Response semantics are unchanged.
 */
export const authenticateStaff =
    (sessions: StaffSessionService = staffSessionService): RequestHandler =>
    async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
        const token = bearerToken(req);
        if (!token) {
            recordAuthFailure("staff", "missing_token", authFailureContextFromRequest(req));
            return next(new UnauthorizedError("Authentication required"));
        }

        try {
            req.staff = await sessions.authenticate(token);
            RequestContextStore.setUserId(req.staff.id);
            next();
        } catch (err) {
            recordAuthFailure("staff", "invalid_token", authFailureContextFromRequest(req));
            next(err);
        }
    };

/** Default-deny: every listed permission must be held. */
export const requirePermission =
    (...required: readonly StaffPermission[]): RequestHandler =>
    (req: Request, _res: Response, next: NextFunction): void => {
        if (!req.staff) {
            recordAuthFailure("staff", "missing_token", authFailureContextFromRequest(req));
            return next(new UnauthorizedError("Authentication required"));
        }
        const granted = req.staff.permissions;
        if (
            required.length === 0 ||
            !required.every((permission) => granted.includes(permission))
        ) {
            recordAuthFailure("staff", "forbidden", authFailureContextFromRequest(req));
            return next(new ForbiddenError("You do not have permission to do this"));
        }
        next();
    };
