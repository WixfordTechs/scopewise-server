import { isIP } from "node:net";
import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { RequestContextStore } from "@middleware/request-context.middleware.js";
import { ServiceUnavailableError, UnauthorizedError } from "@shared/errors/app.error.js";
import { hashToken } from "@shared/security/token.service.js";

export interface BffClient {
    readonly ip: string;
    readonly userAgent?: string;
}

export interface BffGuardOptions {
    readonly secret: () => string | undefined;
    readonly keyHeader: string;
    readonly ipHeader: string;
    readonly userAgentHeader: string;
    readonly notConfiguredMessage: string;
    readonly assign: (req: Request, client: BffClient) => void;
    /** Metric audience for auth-failure counting (`staff` or `user`). */
    readonly audience?: "staff" | "user";
}

const secretMatches = (provided: string | undefined, expected: string): boolean => {
    if (!provided) return false;
    return timingSafeEqual(
        Buffer.from(hashToken(provided), "hex"),
        Buffer.from(hashToken(expected), "hex"),
    );
};

/**
 * Routes behind a BFF are reachable only with its shared secret. Fails closed when
 * no secret is configured, and trusts forwarded client details only after a match.
 */
export const createBffGuard =
    (options: BffGuardOptions): RequestHandler =>
    (req: Request, _res: Response, next: NextFunction) => {
        const secret = options.secret();
        if (!secret) {
            if (options.audience) {
                MetricsRegistry.get().authFailuresTotal.inc({
                    audience: options.audience,
                    reason: "unavailable",
                });
            }
            return next(new ServiceUnavailableError(options.notConfiguredMessage));
        }
        if (!secretMatches(req.header(options.keyHeader), secret)) {
            if (options.audience) {
                MetricsRegistry.get().authFailuresTotal.inc({
                    audience: options.audience,
                    reason: "bff_auth",
                });
            }
            return next(new UnauthorizedError());
        }

        const forwardedIp = req.header(options.ipHeader)?.trim();
        const userAgent = req.header(options.userAgentHeader)?.trim();
        const client: BffClient = {
            ip: forwardedIp && isIP(forwardedIp) ? forwardedIp : (req.ip ?? "unknown"),
            ...(userAgent && { userAgent: userAgent.slice(0, 200) }),
        };
        options.assign(req, client);
        RequestContextStore.setClient(client);
        next();
    };
