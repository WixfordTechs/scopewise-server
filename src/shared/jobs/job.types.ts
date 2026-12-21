export interface JobContext {
    readonly signal: AbortSignal;
    readonly attempt: number;
}

export interface JobDefinition {
    readonly name: string;
    readonly intervalMs: number;
    readonly run: (context: JobContext) => Promise<void>;
    readonly isEnabled?: () => boolean;
    readonly leaseMs?: number;
    /** Maximum execution time for one tick (default scheduler timeout, 15 min). */
    readonly timeoutMs?: number;
    readonly maxAttempts?: number;
    readonly retryBaseDelayMs?: number;
}

export type JobRunStatus = "success" | "failure";
