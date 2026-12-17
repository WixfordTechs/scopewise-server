import { connectDb, disconnectDb } from "@config/db.js";
import { createServer, type Server } from "node:http";
import { app } from "@app";
import { env } from "@config/env.js";
import { logger } from "@utils/logger.js";
import { closeServer, listenServer } from "@utils/http.server.js";
import { mailer } from "@utils/mailer.js";
import { userErasureJob } from "@modules/user-auth/services/user-erasure.job.js";
import { moneyDailyJob } from "@modules/money/services/money.job.js";
import { mediaCleanupJob } from "@modules/media/services/media-cleanup.service.js";
import { fileSweepJob } from "@modules/media/services/file.service.js";
import { staffInviteExpiryJob } from "@modules/staff-auth/services/staff-invite-expiry.job.js";
import { jobScheduler } from "@shared/jobs/job.scheduler.js";
import { makeOutboxJob } from "@shared/outbox/outbox.worker.js";
import { registerMailHandlers } from "@modules/notifications/mail-handlers.js";
import { PushService } from "@modules/notifications/services/push.service.js";
import { setTimeout as delay } from "node:timers/promises";
import { beginShutdown, isShuttingDown, markStartupComplete } from "@shared/lifecycle.js";
import type { AddressInfo } from "node:net";

const connections_checking_interval = 5_000;
const keep_alive_timeout = 65_000;
const headers_timeout = 30_000;
const request_timeout = 30_000;
const drain_delay = env.isProduction ? 5_000 : 0;
const cleanup_margin = 15_000;
// The per-request budget now lives in env; take it into account when sizing the
// window we allow in-flight requests before forcing exit.
const request_tail =
    request_timeout + Math.max(connections_checking_interval, env.REQUEST_TIMEOUT_MS);
const shutdownTimeout = request_tail + cleanup_margin;
const logFlushTimeout = 500;
const terminationDeadline = drain_delay + shutdownTimeout + logFlushTimeout;

const listen_errors: Readonly<Record<string, string>> = {
    EADDRINUSE: "is already in use",
    EACCES: "requires elevated privileges",
};

let server: Server | null = null;
let httpClosePromise: Promise<void> | null = null;
let listenPromise: Promise<AddressInfo> | null = null;
let exitPromise: Promise<never> | null = null;
let pendingExitCode = 0;
let drainController: AbortController | null = null;

type CleanUpStep = readonly [label: string, close: () => void | Promise<void>];

const runCleanupStep = async ([label, close]: CleanUpStep): Promise<void> => {
    try {
        await close();
    } catch (err) {
        pendingExitCode = 1;
        logSafely("error", { err }, `Failed to close ${label}`);
    }
};
const abortGracefulShutdown = (): void => {
    drainController?.abort();
    server?.closeAllConnections();
};
const logSafely = (
    level: "fatal" | "error" | "warn" | "info",
    bindings: Record<string, unknown>,
    message: string,
): void => {
    try {
        logger[level](bindings, message);
    } catch {
        // A unserialisable binding must never prevent shutdown.
        try {
            logger[level](`${message} (error details unserializable)`);
        } catch {
            // Logging is best-effort during teardown; never rethrow.
        }
    }
};

const closeHttpServer = async (): Promise<void> => {
    if (httpClosePromise) return httpClosePromise;
    const activeServer = server;
    if (!activeServer) return;
    httpClosePromise = (async (): Promise<void> => {
        let listenError: unknown;
        try {
            if (listenPromise) await listenPromise;
        } catch (err) {
            listenError = err;
        }
        if (await closeServer(activeServer)) logSafely("info", {}, "http server closed");
        if (listenError) {
            throw listenError instanceof Error
                ? listenError
                : new Error(`http server listen failed: ${JSON.stringify(listenError)}`);
        }
    })();
    return httpClosePromise;
};

const initiateShutdown = (reason: string, exitCode: number): void => {
    void shutdown(reason, exitCode).catch((err: unknown) => {
        pendingExitCode = 1;
        abortGracefulShutdown();
        logSafely("fatal", { err, reason }, "shutdown failed");
        void exitAfterFlush(1);
    });
};

const shutdown = async (reason: string, exitCode: number): Promise<void> => {
    if (exitCode !== 0 && pendingExitCode === 0) pendingExitCode = exitCode;
    if (isShuttingDown()) {
        if (exitCode !== 0) {
            abortGracefulShutdown();
            logSafely("error", { reason, exitCode }, "fatal error during shutdown");
        }
        return;
    }
    beginShutdown();

    logSafely("info", { reason, exitCode }, "Shutting down");

    if (pendingExitCode === 0 && drain_delay > 0) {
        logSafely("info", { drain_delay: drain_delay }, "Draining before closing listener");
        drainController = new AbortController();
        try {
            await delay(drain_delay, undefined, {
                signal: drainController.signal,
            });
        } catch (err) {
            if (!drainController.signal.aborted) throw err;
        } finally {
            drainController = null;
        }
    }
    if (pendingExitCode !== 0) server?.closeAllConnections();

    const forceTimer = setTimeout(() => {
        server?.closeAllConnections();
        logSafely(
            "error",
            { timeout: shutdownTimeout },
            "graceful shutdown timedout and forcing exit",
        );
        void exitAfterFlush(1);
    }, shutdownTimeout);

    await runCleanupStep(["job scheduler", () => jobScheduler.stop()]);
    await runCleanupStep(["HTTP server", closeHttpServer]);
    await runCleanupStep(["database connection", disconnectDb]);
    await runCleanupStep(["smtp transport", () => mailer.close()]);
    clearTimeout(forceTimer);
    await exitAfterFlush(pendingExitCode);
};

/**
 * Waits for pending log records, but never longer than `timeoutMs`.
 *
 * `Promise.race` needs every member to be a real thenable *from the type
 * checker's point of view*; if a member's type degrades to `any` (e.g. a
 * missing `@types/*` package), typed lint reports
 * `await-thenable` / "non-Promise values passed to promise aggregator" here
 * even though the code is correct. Building the pair through a typed tuple
 * keeps the intent explicit and the types honest.
 */
const flushLogsWithin = async (timeoutMs: number): Promise<void> => {
    const attempts: readonly [Promise<void>, Promise<void>] = [logger.flush(), delay(timeoutMs)];
    try {
        await Promise.race(attempts);
    } catch {
        // Logging is best-effort during teardown; never block the exit on it.
    }
};

const exitAfterFlush = (code: number): Promise<never> => {
    if (code !== 0) pendingExitCode = code;
    exitPromise ??= (async (): Promise<never> => {
        await flushLogsWithin(logFlushTimeout);
        process.exit(pendingExitCode);
    })();
    return exitPromise;
};

const attachProcessHandlers = (): void => {
    const onFatal =
        (reason: string, level: "fatal" | "error") =>
        (err: unknown): void => {
            logSafely(level, { err }, `${reason} — initiating shutdown`);
            initiateShutdown(reason, 1);
        };

    process.on("uncaughtException", onFatal("uncaughtException", "fatal"));
    process.on("unhandledRejection", onFatal("unhandledRejection", "error"));

    const signals: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGQUIT", "SIGHUP"];
    for (const signal of signals) {
        process.on(signal, () => {
            if (isShuttingDown()) {
                pendingExitCode = 1;
                abortGracefulShutdown();
                logSafely("warn", { signal }, "repeated termination signal forcing exit");
                void exitAfterFlush(1);
                return;
            }
            initiateShutdown(signal, 0);
        });
    }
};

const startServer = async (): Promise<void> => {
    await connectDb();
    if (isShuttingDown()) return;
    registerMailHandlers();
    jobScheduler.register(mediaCleanupJob);
    jobScheduler.register(fileSweepJob);
    jobScheduler.register(userErasureJob);
    jobScheduler.register(moneyDailyJob);
    jobScheduler.register(staffInviteExpiryJob);
    jobScheduler.register(makeOutboxJob());
    jobScheduler.start();
    const httpServer = createServer(
        {
            connectionsCheckingInterval: connections_checking_interval,
        },
        app,
    );
    server = httpServer;
    httpServer.keepAliveTimeout = keep_alive_timeout;
    httpServer.headersTimeout = headers_timeout;
    httpServer.requestTimeout = request_timeout;
    if (isShuttingDown()) return;
    const onServerError = (err: Error): void => {
        logSafely("fatal", { err }, "Server encountered a fatal error");
        initiateShutdown("serverError", 1);
    };
    const pendingListen = (listenPromise = listenServer(httpServer, env.PORT, onServerError));
    let address: AddressInfo;
    try {
        address = await pendingListen;
    } finally {
        if (listenPromise === pendingListen) listenPromise = null;
    }
    if (isShuttingDown()) {
        await closeHttpServer();
        return;
    }

    // Readiness flips true only now: database connected (asserted above),
    // scheduler started, listener accepting. Anything earlier is unready.
    markStartupComplete();

    logger.info(
        {
            port: address.port,
            env: env.NODE_ENV,
            pid: process.pid,
            node: process.version,
            terminationDeadline: terminationDeadline,
        },
        "Server started",
    );

    // Non-blocking: a slow or unreachable mail host must not delay readiness.
    if (mailer.isConfigured()) {
        void mailer
            .verify()
            .then(() => {
                logger.info(
                    { host: env.SMTP_HOST, port: env.SMTP_PORT, secure: env.SMTP_SECURE },
                    "smtp connection verified",
                );
            })
            .catch((err: unknown) => {
                logger.error({ err }, "smtp connection could not be verified");
            });
    } else {
        logger.warn("smtp is not configured — outgoing email is disabled");
    }

    // Same rule as email: a slow auth round-trip must not hold up readiness.
    if (PushService.isConfigured()) {
        void PushService.verify()
            .then(() => {
                logger.info("firebase credentials verified");
            })
            .catch((err: unknown) => {
                logger.error({ err }, "firebase credentials could not be verified");
            });
    } else {
        logger.warn("firebase is not configured — push notifications are disabled");
    }

    if (env.isDevelopment) {
        const baseUrl = `http://localhost:${address.port}`;
        logger.info({ api: `${baseUrl}`, health: `${baseUrl}/health` }, "Local endpoints");
    }
};
attachProcessHandlers();
try {
    await startServer();
} catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code ?? "";
    const listenError = listen_errors[code];
    logSafely(
        "fatal",
        { err, ...(listenError && { port: env.PORT }) },
        listenError ? `Port ${env.PORT} ${listenError}` : "Failed to start server",
    );
    await shutdown("startupFailure", 1);
}
