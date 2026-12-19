/**
 * Provider-neutral error-tracking hook (M2-T10 / INF-09).
 *
 * No external vendor is approved yet (X-OPS-01), so the default reporter is a no-op. The hook
 * carries only bounded, non-sensitive operational fields: never cookies, tokens, request bodies,
 * query strings, user emails or exception messages. When a vendor is approved, register one
 * adapter here and apply the same redaction rules as the structured logger.
 */
export interface ErrorReport {
    readonly code: string;
    readonly statusCode: number;
    readonly requestId: string | undefined;
    readonly method: string;
    /** Matched route pattern when available, never the raw URL or query string. */
    readonly route: string;
    readonly environment: string;
    readonly occurredAt: string;
}

export type ErrorReporter = (report: ErrorReport) => void;

let reporter: ErrorReporter | null = null;

/** Registers the process-wide unexpected-error reporter; pass null to uninstall it. */
export const setErrorReporter = (next: ErrorReporter | null): void => {
    reporter = next;
};

/** Emits one bounded report; a faulty reporter can never change the HTTP response. */
export const reportUnexpectedError = (report: ErrorReport): void => {
    if (!reporter) return;
    try {
        reporter(report);
    } catch {
        // Telemetry must stay best-effort; the original error is already logged.
    }
};
