import { Router, type Request, type Response } from "express";
import mongoose from "mongoose";
import { GetHealthStatusQuery } from "@modules/health/queries/get-health-status.query.js";
import { ApiResponse } from "@shared/http/api-response.js";

/**
 * Liveness and readiness endpoints.
 *
 * Two endpoints because they answer different questions — conflating them is
 * the most common cause of restart loops in Kubernetes:
 *
 *  - `/health/live`  : "is this process alive?" Never touches dependencies.
 *  - `/health/ready` : "can this process serve traffic?" Pings MongoDB.
 *
 * The base `/health` path is an alias for readiness, for simple probes.
 */
export class HealthController {
    public static live = (_req: Request, res: Response): void => {
        ApiResponse.ok(res, {
            status: "ok",
            uptimeSeconds: Math.round(process.uptime()),
        });
    };

    public static ready = async (_req: Request, res: Response): Promise<void> => {
        const status = await GetHealthStatusQuery.execute();
        const code = status.database === "up" ? 200 : 503;

        res.status(code).json({
            success: status.database === "up",
            statusCode: code,
            message: status.database === "up" ? "Ready" : "Not ready",
            data: status,
        });
    };
}

/** Creates the health router. Mounted at `/health`. */
export const createHealthRouter = (): Router => {
    const router = Router();

    // NOTE: never `router.use("/", router)` — a router mounted on itself recurses
    // until the stack overflows.
    router.get("/", HealthController.ready);
    router.get("/live", HealthController.live);
    router.get("/ready", HealthController.ready);

    return router;
};

/** Exposed for tests that want to assert DB state without an HTTP round-trip. */
export const isDatabaseConnected = (): boolean =>
    mongoose.connection.readyState === mongoose.ConnectionStates.connected;
