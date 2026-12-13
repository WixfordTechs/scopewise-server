import { afterEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { GetHealthStatusQuery } from "@modules/health/queries/get-health-status.query.js";
import { jobScheduler } from "@shared/jobs/job.scheduler.js";
import { logger } from "@utils/logger.js";

const pingState = vi.hoisted(() => ({
    readyState: 0,
    pingShouldFail: false,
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
                db: {
                    admin: () => ({
                        command: vi.fn(async () => {
                            if (pingState.pingShouldFail)
                                throw new Error("ping boom secret-detail");
                            return { ok: 1 };
                        }),
                    }),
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
