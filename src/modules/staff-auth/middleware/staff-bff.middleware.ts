import { isIP } from "node:net";
import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { env } from "@config/env.js";
import { RequestContextStore } from "@middleware/request-context.middleware.js";
import { ServiceUnavailableError, UnauthorizedError } from "@shared/errors/app.error.js";
import { hashToken } from "@modules/staff-auth/services/token.service.js";

export const bff_key_header = "x-staff-bff-key";
export const bff_client_ip_header = "x-staff-client-ip";
export const bff_user_agent_header = "x-staff-user-agent";

const secretMatches = (provided: string | undefined, expected: string): boolean => {
    if (!provided) return false;
    return timingSafeEqual(
        Buffer.from(hashToken(provided), "hex"),
        Buffer.from(hashToken(expected), "hex"),
    );
};

/**
 * Staff routes are reachable only through the admin BFF. Fails closed when no
 * secret is configured, and trusts forwarded client details only after a match.
 */
export const requireBff =
    (): RequestHandler => (req: Request, _res: Response, next: NextFunction) => {
        const secret = env.STAFF_BFF_SECRET;
        if (!secret)
            return next(new ServiceUnavailableError("Staff authentication is not configured"));
        if (!secretMatches(req.header(bff_key_header), secret))
            return next(new UnauthorizedError());

        const forwardedIp = req.header(bff_client_ip_header)?.trim();
        const userAgent = req.header(bff_user_agent_header)?.trim();
        req.staffClient = {
            ip: forwardedIp && isIP(forwardedIp) ? forwardedIp : (req.ip ?? "unknown"),
            ...(userAgent && { userAgent: userAgent.slice(0, 200) }),
        };
        RequestContextStore.setClient(req.staffClient);
        next();
    };
