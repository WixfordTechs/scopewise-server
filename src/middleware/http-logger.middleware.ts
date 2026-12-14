import type { IncomingMessage, ServerResponse } from "node:http";
import type { RequestHandler } from "express";
import { pinoHttp, type Options as PinoHttpOptions } from "pino-http";
import { getRequestId } from "@middleware/request-context.middleware.js";
import { logger } from "@utils/logger.js";

/** Paths that would otherwise flood logs on every probe. */
const quietPaths = new Set(["/health", "/health/live", "/health/ready", "/metrics"]);

/**
 * Access logs record the path only. Query strings can carry bearer-like
 * values (`?token=`, `?code=`, `?api_key=`), and reset/export links do exactly
 * that, so the query is dropped entirely rather than trying to redact by key.
 */
export const sanitiseLoggedUrl = (url: string | undefined): string | undefined => {
    if (url === undefined) return undefined;
    const queryIndex = url.indexOf("?");
    return queryIndex === -1 ? url : `${url.slice(0, queryIndex)}?[REDACTED]`;
};

/**
 * HTTP access logging, wired to the application logger.
 *
 * Emits one structured record per request with method, path, status, latency
 * and the correlation id, and demotes successful health probes to `debug`.
 */
export class HttpLoggerMiddleware {
    public static handle(): RequestHandler {
        const options: PinoHttpOptions = {
            logger: logger.raw,
            // Reuse the context id rather than letting pino-http mint another.
            genReqId: (_req: IncomingMessage, res: ServerResponse) =>
                getRequestId(undefined) ??
                (typeof res.getHeader("X-Request-Id") === "string"
                    ? (res.getHeader("X-Request-Id") as string)
                    : crypto.randomUUID()),
            customLogLevel: (_req, res, err) => {
                if (err || res.statusCode >= 500) return "error";
                // 4xx is caller error, not an incident: keep it at debug so real
                // problems are not buried under bot scans and bad links.
                return "debug";
            },
            customSuccessMessage: (req, res) => `${req.method ?? "HTTP"} ${res.statusCode}`,
            customErrorMessage: (req, res) => `${req.method ?? "HTTP"} ${res.statusCode} (error)`,
            serializers: {
                req: (req: IncomingMessage & { method?: string; url?: string }) => ({
                    method: req.method,
                    url: sanitiseLoggedUrl(req.url),
                }),
                res: (res: ServerResponse) => ({ statusCode: res.statusCode }),
            },
            // Skip access logs for cluster health probes unless something broke.
            autoLogging: {
                ignore: (req: IncomingMessage) => {
                    const path = (req.url ?? "").split("?")[0] ?? "";
                    return quietPaths.has(path);
                },
            },
        };

        return pinoHttp(options);
    }
}
