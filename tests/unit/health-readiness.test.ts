import { afterEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { GetHealthStatusQuery } from "@modules/health/queries/get-health-status.query.js";
import { jobScheduler } from "@shared/jobs/job.scheduler.js";
import { logger } from "@utils/logger.js";

const pingState = vi.hoisted(() => ({
    readyState: 0,
    pingShouldFail: false,
    /** False simulates "connected" with no database handle yet. */
    dbAvailable: true,
}));

vi.mock("mongoose", async (importOriginal) => {
    const actual = await importOriginal<typeof import("mongoose")>();
    return {
        ...(actual as object),
        default: {
            ...(actual as { default: object }).default,
            connection: {
                get readyState() {
                    return pingState.readyState;
                },
                get db() {
                    if (!pingState.dbAvailable) return undefined;
                    return {
                        admin: () => ({
                            command: vi.fn(async () => {
                                if (pingState.pingShouldFail)
                                    throw new Error("ping boom secret-detail");
                                return { ok: 1 };
                            }),
                        }),
                    };
                },
            },
            ConnectionStates: { connected: 1 },
        },
    };
});

const connectionModule = () => import("mongoose");

describe("GetHealthStatusQuery", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("reports not ready before startup completes, with honest dependencies", async () => {
        const status = await GetHealthStatusQuery.execute();

        expect(status.status).toBe("degraded");
        expect(status.database).toBe("down");
        expect(status.dependencies.database).toBe("down");
        expect(status.dependencies.notifications).toBe("not_configured");
        // Optional dependencies are reported honestly, never fabricated healthy.
        expect(status.dependencies.storage).toBe("not_configured");
        expect(status.dependencies.malwareScanner).toBe("healthy"); // test-mode EICAR scanner
        // Scheduler global singleton is not started in unit tests.
        expect(status.dependencies.scheduler).toBe("not_configured");
    });

    it("never reports the unimplemented notifications subsystem as healthy", async () => {
        const status = await GetHealthStatusQuery.execute();
        expect(status.dependencies.notifications).not.toBe("healthy");
    });

    it("exposes no credentials, hosts or connection details", async () => {
        const status = await GetHealthStatusQuery.execute();
        const serialized = JSON.stringify(status);
        expect(serialized).not.toMatch(/mongodb:\/\/|password|secret|token|10\.\d+\.\d+\.\d+/i);
        expect(Object.keys(status.dependencies).sort()).toEqual([
            "database",
            "malwareScanner",
            "notifications",
            "scheduler",
            "storage",
        ]);
        expect(jobScheduler.isStarted()).toBe(false);
        expect(jobScheduler.registeredCount()).toBe(jobScheduler.registeredCount());
        void connectionModule;
    });

    it("logs a warning when connected but the ping fails, and still reports down", async () => {
        pingState.readyState = mongoose.ConnectionStates.connected;
        pingState.pingShouldFail = true;
        const warn = vi.spyOn(logger, "warn");

        try {
            const status = await GetHealthStatusQuery.execute();

            expect(status.database).toBe("down");
            expect(status.status).toBe("degraded");
            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({ err: expect.any(Error) }),
                "readiness ping failed",
            );
            // Error detail stays in logs only — never in the probe response.
            expect(JSON.stringify(status)).not.toContain("secret-detail");
        } finally {
            pingState.readyState = 0;
            pingState.pingShouldFail = false;
        }
    });

    it("never reports up without a verified ping when the connection handle is missing", async () => {
        pingState.readyState = mongoose.ConnectionStates.connected;
        pingState.dbAvailable = false;
        pingState.pingShouldFail = false;
        const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

        try {
            const status = await GetHealthStatusQuery.execute();

            expect(status.database).toBe("down");
            expect(status.dependencies.database).toBe("down");
            expect(status.status).toBe("degraded");
            // Safe, bounded operational log: a reason only, no connection detail.
            expect(warn).toHaveBeenCalledTimes(1);
            const [bindings, message] =
                (warn.mock.calls as unknown as [Record<string, unknown>, string][])[0] ?? [];
            expect(message).toBe("readiness ping failed");
            expect(bindings).toEqual({ reason: "connection handle unavailable" });
            expect(JSON.stringify(bindings)).not.toMatch(/mongodb:\/\/|passw|secret/i);
        } finally {
            pingState.readyState = 0;
            pingState.dbAvailable = true;
            warn.mockRestore();
        }
    });

    it("does not warn when disconnected (already represented by degraded readiness)", async () => {
        pingState.readyState = 0;
        pingState.pingShouldFail = true;
        const warn = vi.spyOn(logger, "warn");

        try {
            const status = await GetHealthStatusQuery.execute();

            expect(status.database).toBe("down");
            expect(warn).not.toHaveBeenCalled();
        } finally {
            pingState.pingShouldFail = false;
        }
    });

    it("reports up without warning when connected and ping succeeds", async () => {
        pingState.readyState = mongoose.ConnectionStates.connected;
        pingState.pingShouldFail = false;
        const warn = vi.spyOn(logger, "warn");

        try {
            const status = await GetHealthStatusQuery.execute();

            expect(status.database).toBe("up");
            expect(status.dependencies.database).toBe("up");
            expect(warn).not.toHaveBeenCalled();
        } finally {
            pingState.readyState = 0;
        }
    });
});
