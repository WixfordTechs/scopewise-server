import { proxyHint } from "@shared/http/proxy-hint.middleware.js";
import compression from "compression";
import cors from "cors";
import type { CorsOptions } from "cors";
import express, { type Express, type RequestHandler } from "express";
import helmet from "helmet";
import { env } from "@config/env.js";
import { ErrorMiddleware } from "@middleware/error.middleware.js";
import { HttpLoggerMiddleware } from "@middleware/http-logger.middleware.js";
import { MetricsMiddleware, metricsHandler } from "@middleware/metrics.middleware.js";
import { NotFoundMiddleware } from "@middleware/not-found.middleware.js";
import { RequestContextMiddleware } from "@middleware/request-context.middleware.js";
import { RequestTimeoutMiddleware } from "@middleware/request-timeout.middleware.js";
import { createDocsRouter, isDocsEnabled } from "@routes/docs.routes.js";
import { apiRouter } from "@routes/index.js";
import {
    createRateLimiter,
    isHealthRequest,
    isReadOnlyRequest,
} from "@shared/rate-limit/rate-limiter.js";

/**
 * Builds the Express application with a deliberately ordered middleware stack:
 *
 *  1. request context  — id available to everything below
 *  2. security         — helmet: headers before any other work
 *  3. CORS + compression
 *  4. rate limit       — cheap rejection before parsing bodies
 *  5. body parsing     — bounded by BODY_LIMIT
 *  6. access logging   — after parsing so payload size is known
 *  7. metrics          — route-aware latency/count instrumentation
 *  8. timeout          — budget covers the handler, not the socket
 *  9. routes           — incl. `/metrics` and `/docs` when enabled
 * 10. 404
 * 11. error handler    — last, by definition
 *
 * Express distinguishes middleware by arity and order, so this sequence is the
 * contract; do not reorder without updating the tests.
 */
export class AppFactory {
    /**
     * Creates a fully configured Express app.
     *
     * @param options.rateLimit - Disable in tests to keep them deterministic.
     * @param options.rateLimits - Override the read/write budgets; tests that assert throttle
     *   behaviour set small numbers instead of flooding the real ones.
     */
    public static create(
        options: { rateLimit?: boolean; rateLimits?: { read: number; write: number } } = {},
    ): Express {
        const app = express();

        app.disable("x-powered-by");
        app.set("trust proxy", env.TRUST_PROXY);
        if (env.isProduction) app.use(proxyHint(env.TRUST_PROXY));

        // 1. Request context (must precede logging and error handling).
        app.use(RequestContextMiddleware.handle());

        // 2. Security headers.
        app.use(
            helmet({
                // API responses are JSON: CSP is meaningless and blocks nothing,
                // but crossOriginResourcePolicy and referrer policy matter for browser fetches.
                contentSecurityPolicy: false,
                crossOriginResourcePolicy: { policy: "same-site" },
                referrerPolicy: { policy: "no-referrer" },
            }),
        );

        // 3. CORS.
        app.use(cors(AppFactory.corsOptions()));

        // 3b. Response compression — cheap, and large JSON payloads shrink ~80%.
        app.use(compression());

        // 4. Rate limiting (before body parsing to save CPU on abuse).
        if (options.rateLimit !== false) {
            app.use(
                AppFactory.readRateLimiter(options.rateLimits?.read ?? env.RATE_LIMIT_READ_MAX),
            );
            app.use(AppFactory.rateLimiter(options.rateLimits?.write ?? env.RATE_LIMIT_MAX));
        }

        // 5. Body parsing.
        app.use(express.json({ limit: env.BODY_LIMIT }));
        // The API speaks JSON; flat urlencoded bodies are bounded and never parsed into nested objects.
        app.use(
            express.urlencoded({
                extended: false,
                limit: env.BODY_LIMIT,
                parameterLimit: 100,
            }),
        );

        // 6. Access logging.
        app.use(HttpLoggerMiddleware.handle());

        // 7. Prometheus instrumentation (must precede routes to see `req.route`).
        app.use(MetricsMiddleware.instrument());

        // 8. Per-request timeout.
        app.use(new RequestTimeoutMiddleware(env.REQUEST_TIMEOUT_MS).handle());

        // 9. Routes.
        app.use(apiRouter);

        // Operational endpoints. Both expose internal structure, so they are
        // mounted only when explicitly enabled (off by default in production).
        if (MetricsMiddleware.isEnabled()) {
            app.get("/metrics", metricsHandler);
        }
        if (isDocsEnabled()) {
            app.use("/docs", createDocsRouter());
        }

        // 10. Unmatched routes -> 404 AppError.
        app.use(NotFoundMiddleware.handle());

        // 11. Error handler (must be last).
        app.use(ErrorMiddleware.handle());

        return app;
    }

    private static corsOptions(): CorsOptions {
        const allowed = env.CORS_ORIGINS;

        return {
            // No configured origins => same-origin only.
            origin: allowed.length === 0 ? false : allowed,
            credentials: true,
            methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
            allowedHeaders: [
                "Content-Type",
                "Authorization",
                "Idempotency-Key",
                "X-File-Name",
                "X-Request-Id",
            ],
            exposedHeaders: ["X-Request-Id"],
            maxAge: 86_400,
        };
    }

    /**
     * Two budgets, one per kind of traffic. Reads are counted apart from mutations because a single
     * project card issues nine of them: under one shared counter, ordinary browsing reads as abuse.
     * A mutation keeps the stricter budget, and every sensitive route keeps its own limiter on top.
     */
    private static readRateLimiter(limit: number): RequestHandler {
        return createRateLimiter({
            name: "global-read",
            windowMs: env.RATE_LIMIT_WINDOW_MS,
            limit,
            skip: (req) => isHealthRequest(req) || !isReadOnlyRequest(req),
        });
    }

    private static rateLimiter(limit: number): RequestHandler {
        return createRateLimiter({
            name: "global",
            windowMs: env.RATE_LIMIT_WINDOW_MS,
            limit,
            skip: (req) => isHealthRequest(req) || isReadOnlyRequest(req),
        });
    }
}

/** The shared application instance used by `server.ts`. */
export const app: Express = AppFactory.create();
