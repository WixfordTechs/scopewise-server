/**
 * Bounded log emission for attacker-controlled events.
 *
 * Authentication failures are driven by the caller, so a naive "warn on every
 * failure" turns credential stuffing into a disk/ingest cost incident. The
 * metric counter still records every failure; only the log line is rate
 * limited per key, and the number of suppressed lines is reported on the next
 * emitted line so operators can tell "quiet" from "saturated".
 *
 * In-process and intentionally simple: no timers, no external state. Each
 * process reports its own window, which is enough for a warning-level signal.
 */
export interface LogRateLimiterOptions {
    /** Window length in milliseconds. */
    readonly windowMs?: number;
    /** Maximum emitted log lines per key per window. */
    readonly maxPerWindow?: number;
    /** Injectable clock (tests). */
    readonly now?: () => number;
}

interface WindowState {
    windowStart: number;
    emitted: number;
    suppressed: number;
}

export interface LogRateLimitDecision {
    readonly allowed: boolean;
    /** Suppressed lines since the last emitted line for this key. */
    readonly suppressed: number;
}

export class LogRateLimiter {
    private readonly windowMs: number;
    private readonly maxPerWindow: number;
    private readonly now: () => number;
    private readonly states = new Map<string, WindowState>();
    private readonly maxKeys = 64;

    constructor(options: LogRateLimiterOptions = {}) {
        this.windowMs = options.windowMs ?? 60_000;
        this.maxPerWindow = options.maxPerWindow ?? 20;
        this.now = options.now ?? Date.now;
    }

    public take(key: string): LogRateLimitDecision {
        const now = this.now();
        let state = this.states.get(key);
        if (!state || now - state.windowStart >= this.windowMs) {
            // Carry the suppressed count into the new window so the next
            // emitted line reports what the previous window hid.
            const carried = state?.suppressed ?? 0;
            state = { windowStart: now, emitted: 0, suppressed: carried };
            if (!this.states.has(key) && this.states.size >= this.maxKeys) {
                this.evictOldest();
            }
            this.states.set(key, state);
        }

        if (state.emitted < this.maxPerWindow) {
            state.emitted += 1;
            const suppressed = state.suppressed;
            state.suppressed = 0;
            return { allowed: true, suppressed };
        }

        state.suppressed += 1;
        return { allowed: false, suppressed: state.suppressed };
    }

    /** Test helper: forget all windows. */
    public reset(): void {
        this.states.clear();
    }

    private evictOldest(): void {
        let oldestKey: string | undefined;
        let oldestStart = Number.POSITIVE_INFINITY;
        for (const [key, state] of this.states) {
            if (state.windowStart < oldestStart) {
                oldestStart = state.windowStart;
                oldestKey = key;
            }
        }
        if (oldestKey !== undefined) this.states.delete(oldestKey);
    }
}
