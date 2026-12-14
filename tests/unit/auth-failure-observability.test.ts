import { afterEach, describe, expect, it, vi } from "vitest";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import {
    authFailureLogLimiter,
    recordAuthFailure,
    type AuthFailureContext,
} from "@shared/security/auth-failure.js";
import { LogRateLimiter } from "@utils/log-rate-limit.js";
import { logger } from "@utils/logger.js";

const metricValue = async (name: string, labels: Record<string, string>): Promise<number> => {
    const text = await MetricsRegistry.get().render();
    for (const line of text.split("\n")) {
        if (
            line.startsWith(`${name}{`) &&
            Object.entries(labels).every(([key, value]) => line.includes(`${key}="${value}"`))
        ) {
            return Number(line.trim().split(/\s+/).pop());
        }
    }
    return 0;
};

/**
 * Captures emitted auth-failure records. `snapshot()` must be read *before*
 * `restore()`, because `mockRestore` clears the recorded calls.
 */
const captureAuthLogs = () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
    // `logger.warn` is overloaded, so vitest types the mock calls as the
    // single-string form; the tests deliberately inspect the bindings form.
    const bindingsOf = (calls: unknown[][]): Record<string, unknown>[] =>
        calls.map(([bindings]) => bindings as Record<string, unknown>);
    const snapshot = () => ({
        warned: bindingsOf(warn.mock.calls as unknown as unknown[][]),
        debugged: bindingsOf(debug.mock.calls as unknown as unknown[][]),
        warnCalls: warn.mock.calls.length,
    });
    return {
        snapshot,
        restore: () => {
            warn.mockRestore();
            debug.mockRestore();
        },
    };
};

afterEach(() => {
    authFailureLogLimiter.reset();
});

describe("authentication failure observability (M2-T10)", () => {
    it("counts each failure once with bounded labels", async () => {
        const before = await metricValue("auth_failures_total", {
            audience: "user",
            reason: "invalid_credentials",
        });
        authFailureLogLimiter.reset();
        const logs = captureAuthLogs();
        try {
            recordAuthFailure("user", "invalid_credentials");
        } finally {
            logs.restore();
        }

        expect(
            (await metricValue("auth_failures_total", {
                audience: "user",
                reason: "invalid_credentials",
            })) - before,
        ).toBe(1);
    });

    it("logs bounded reason fields and nothing identity- or credential-shaped", () => {
        authFailureLogLimiter.reset();
        const logs = captureAuthLogs();
        let snapshot: ReturnType<typeof logs.snapshot>;
        try {
            // An untyped caller passing extra fields must not leak them: only
            // the allow-listed context shape is serialised.
            const leaky = {
                method: "POST",
                route: "/api/v1/auth/login",
                requestId: "req-123",
                email: "victim@example.test",
                password: "Admin@123456",
                token: "bearer-token-value",
                authorization: "Bearer bearer-token-value",
                cookie: "sw_session=cookie-value",
            } as unknown as AuthFailureContext;

            recordAuthFailure("user", "invalid_credentials", leaky);
            snapshot = logs.snapshot();
        } finally {
            logs.restore();
        }

        const entries = snapshot.warned;
        expect(entries).toHaveLength(1);
        const bindings = entries[0] as Record<string, unknown>;

        expect(bindings).toEqual({
            audience: "user",
            reason: "invalid_credentials",
            method: "POST",
            route: "/api/v1/auth/login",
            requestId: "req-123",
        });

        const text = JSON.stringify(bindings);
        for (const secret of [
            "victim@example.test",
            "Admin@123456",
            "bearer-token-value",
            "cookie-value",
        ]) {
            expect(text).not.toContain(secret);
        }
    });

    it("uses warn for credential/config failures and debug for routine token rejections", () => {
        authFailureLogLimiter.reset();
        const logs = captureAuthLogs();
        let snapshot: ReturnType<typeof logs.snapshot>;
        try {
            recordAuthFailure("staff", "missing_token");
            recordAuthFailure("staff", "invalid_token");
            recordAuthFailure("staff", "forbidden");
            recordAuthFailure("staff", "invalid_credentials");
            recordAuthFailure("user", "bff_auth");
            recordAuthFailure("user", "unavailable");
            snapshot = logs.snapshot();
        } finally {
            logs.restore();
        }

        const warned = snapshot.warned.map((b) => b["reason"]);
        const debugged = snapshot.debugged.map((b) => b["reason"]);

        expect(debugged).toEqual(["missing_token", "invalid_token"]);
        expect(warned).toEqual(["forbidden", "invalid_credentials", "bff_auth", "unavailable"]);
    });

    it("bounds log volume from attacker-controlled repeated failures", () => {
        authFailureLogLimiter.reset();
        const logs = captureAuthLogs();
        const outcomes: boolean[] = [];
        let snapshot: ReturnType<typeof logs.snapshot>;
        try {
            for (let i = 0; i < 50; i += 1) {
                outcomes.push(recordAuthFailure("user", "invalid_credentials").logged);
            }
            snapshot = logs.snapshot();
        } finally {
            logs.restore();
        }

        // 20 logged, the rest suppressed — the metric is not suppressed.
        expect(outcomes.filter(Boolean)).toHaveLength(20);
        expect(snapshot.warnCalls).toBe(20);
    });

    it("reports suppressed lines on the next emitted record", () => {
        let clock = 0;
        const limiter = new LogRateLimiter({
            windowMs: 1_000,
            maxPerWindow: 1,
            now: () => clock,
        });

        expect(limiter.take("k")).toEqual({ allowed: true, suppressed: 0 });
        expect(limiter.take("k").allowed).toBe(false);
        expect(limiter.take("k").allowed).toBe(false);

        // Next window: one emission is allowed again and reports what it hid.
        clock = 1_500;
        expect(limiter.take("k")).toEqual({ allowed: true, suppressed: 2 });
    });
});
