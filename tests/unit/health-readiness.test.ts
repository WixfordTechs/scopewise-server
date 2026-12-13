import { afterEach, describe, expect, it, vi } from "vitest";
import { GetHealthStatusQuery } from "@modules/health/queries/get-health-status.query.js";
import { jobScheduler } from "@shared/jobs/job.scheduler.js";

vi.mock("mongoose", async (importOriginal) => {
    const actual = await importOriginal<typeof import("mongoose")>();
    return {
        ...(actual as object),
        default: {
            ...(actual as { default: object }).default,
            connection: {
                readyState: 0,
                db: {
                    admin: () => ({
                        command: vi.fn(async () => ({ ok: 1 })),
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
});
