import { env } from "@config/env.js";
import { service_name } from "@shared/identity.js";
import pino, { type Logger as PinoLogger, type LoggerOptions } from "pino";

/**
 * Wildcard redaction paths.
 *
 * pino matches by *path*, not key name, so `"password"` only redacts a
 * top-level `password` field. `"*.password"` catches it one level deep (e.g.
 * `req.body.password`), and the `req.body` array form covers the common case.
 */
export const redactPaths: readonly string[] = [
    "req.headers.authorization",
    "req.headers.cookie",
    "req.headers['x-api-key']",
    // BFF shared secrets and forwarded client details (staff + customer).
    "req.headers['x-staff-bff-key']",
    "req.headers['x-user-bff-key']",
    "req.headers['x-staff-client-ip']",
    "req.headers['x-user-client-ip']",
    "req.headers['x-staff-user-agent']",
    "req.headers['x-user-user-agent']",
    "res.headers['set-cookie']",
    "*.password",
    "*.newPassword",
    "*.currentPassword",
    "*.refreshToken",
    "*.accessToken",
    "*.token",
    "*.secret",
    "*.apiKey",
    "*.api_key",
    "*.challengeToken",
    "*.recoveryCodes",
    "*.recoveryCode",
    "password",
    "token",
    "secret",
    "challengeToken",
];

/**
 * Application logger.
 *
 * Wraps pino so the rest of the codebase depends on this narrow surface rather
 * than the full pino API, which makes swapping sinks (OTel, CloudWatch) a
 * one-file change.
 */
export class Logger {
    private readonly base: PinoLogger;

    constructor(options: LoggerOptions = {}) {
        const defaultLevel = env.isDevelopment ? "debug" : "info";

        this.base = pino({
            name: service_name,
            level: env.LOG_LEVEL ?? defaultLevel,
            redact: { paths: [...redactPaths], censor: "[REDACTED]" },
            base: { env: env.NODE_ENV, pid: process.pid },
            timestamp: pino.stdTimeFunctions.isoTime,
            ...(!env.isProduction && {
                transport: {
                    target: "pino-pretty",
                    options: {
                        colorize: true,
                        translateTime: "SYS:HH:MM:ss.l",
                        ignore: "pid,hostname,env",
                    },
                },
            }),
            ...options,
        });
    }

    public fatal(bindings: object, message: string): void;
    public fatal(message: string): void;
    public fatal(bindingsOrMessage: object | string, message?: string): void {
        this.base.fatal(bindingsOrMessage as object, message);
    }

    public error(bindings: object, message: string): void;
    public error(message: string): void;
    public error(bindingsOrMessage: object | string, message?: string): void {
        this.base.error(bindingsOrMessage as object, message);
    }

    public warn(bindings: object, message: string): void;
    public warn(message: string): void;
    public warn(bindingsOrMessage: object | string, message?: string): void {
        this.base.warn(bindingsOrMessage as object, message);
    }

    public info(bindings: object, message: string): void;
    public info(message: string): void;
    public info(bindingsOrMessage: object | string, message?: string): void {
        this.base.info(bindingsOrMessage as object, message);
    }

    public debug(bindings: object, message: string): void;
    public debug(message: string): void;
    public debug(bindingsOrMessage: object | string, message?: string): void {
        this.base.debug(bindingsOrMessage as object, message);
    }

    /** Child logger with permanent bindings (e.g. `{ requestId }`). */
    public child(bindings: object): Logger {
        const child = Object.create(Logger.prototype) as Logger;
        Object.defineProperty(child, "base", { value: this.base.child(bindings) });
        return child;
    }

    /** Flush buffered records; resolves immediately for sync destinations. */
    public async flush(): Promise<void> {
        await new Promise<void>((resolve) => {
            this.base.flush(() => {
                resolve();
            });
        });
    }

    /** Escape hatch for `pino-http` and advanced integrations. */
    public get raw(): PinoLogger {
        return this.base;
    }
}

export const logger = new Logger();
