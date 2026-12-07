import mongoose from "mongoose";
import { env } from "@config/env.js";

/** Snapshot returned by the readiness probe. */
export interface HealthStatus {
    readonly status: "ok" | "degraded";
    readonly database: "up" | "down";
    readonly uptimeSeconds: number;
    readonly environment: string;
    readonly version: string;
}

/**
 * Readiness logic, isolated from HTTP so it can be unit-tested directly and
 * reused by other transports (gRPC probes, CLI checks).
 */
export class GetHealthStatusQuery {
    /** Pings MongoDB with a short timeout; never throws. */
    public static async execute(): Promise<HealthStatus> {
        const database = await GetHealthStatusQuery.pingDatabase();

        return {
            status: database === "up" ? "ok" : "degraded",
            database,
            uptimeSeconds: Math.round(process.uptime()),
            environment: env.NODE_ENV,
            version: process.env.npm_package_version ?? "0.0.0",
        };
    }

    private static async pingDatabase(): Promise<"up" | "down"> {
        const connection = mongoose.connection;

        if (connection.readyState !== mongoose.ConnectionStates.connected) return "down";

        try {
            await connection.db?.admin().command({ ping: 1 }, { timeoutMS: 2_000 });
            return "up";
        } catch {
            return "down";
        }
    }
}
