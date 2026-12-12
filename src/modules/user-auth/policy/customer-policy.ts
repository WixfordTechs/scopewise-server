import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ForbiddenError, NotFoundError, UnauthorizedError } from "@shared/errors/app.error.js";
import type { UserRole } from "@modules/user-auth/constants/user-auth.constants.js";
import type { AuthenticatedUser } from "@modules/user-auth/types/user-auth.types.js";

/**
 * What a signed-in customer may do. Two questions only, so modules do not invent their own:
 * does the caller hold a role, and does the caller own this record.
 *
 * Agency team members (several people acting for one agency) need an organisation record
 * that does not exist yet (M7); `canActFor` is the single place to extend when it does.
 */
export const hasRole = (user: AuthenticatedUser, ...roles: readonly UserRole[]): boolean =>
    roles.some((role) => user.roles.includes(role));

export const requireRole = (user: AuthenticatedUser, ...roles: readonly UserRole[]): void => {
    if (!hasRole(user, ...roles)) {
        throw new ForbiddenError("This action is not available for your account type.");
    }
};

/** Who may act on records owned by `ownerId`. Today only the owner; see the note above. */
export const canActFor = (user: AuthenticatedUser, ownerId: string): boolean => user.id === ownerId;

/**
 * Hides records from non-owners: answers "not found" rather than "forbidden", so ids cannot
 * be used to learn which records exist.
 */
export const assertCanActFor = (user: AuthenticatedUser, ownerId: string): void => {
    if (!canActFor(user, ownerId)) throw new NotFoundError();
};

/** Route guard for a role; use after `authenticateUser()`. */
export const requireUserRole =
    (...roles: readonly UserRole[]): RequestHandler =>
    (req: Request, _res: Response, next: NextFunction): void => {
        try {
            if (!req.customer) throw new UnauthorizedError("Authentication required");
            requireRole(req.customer, ...roles);
            next();
        } catch (err) {
            next(err);
        }
    };
