import type { RequestHandler } from "express";
import { logger } from "@utils/logger.js";

/**
 * Logs once when `X-Forwarded-For` arrives although no proxy is trusted: every visitor then
 * shares the proxy's address, so one person can trip rate limits for everyone.
 */
export const proxyHint = (trustProxy: number | string): RequestHandler => {
    let warned = false;
    return (req, _res, next) => {
        if (!warned && trustProxy === 0 && req.headers["x-forwarded-for"] !== undefined) {
            warned = true;
            logger.warn(
                { remoteAddress: req.socket.remoteAddress },
                "X-Forwarded-For received while TRUST_PROXY=0: set TRUST_PROXY to the proxies in front of this server (docs/hosting-and-proxies.md)",
            );
        }
        next();
    };
};
