import mongoose from "mongoose";
import { env } from "@config/env.js";
import { jobScheduler } from "@shared/jobs/job.scheduler.js";
import { isShuttingDown, isStartupComplete } from "@shared/lifecycle.js";
import { mediaStorage } from "@shared/media/cloudinary.storage.js";
import { probeMalwareScanner } from "@modules/media/services/malware-scanner.js";
import { logger } from "@utils/logger.js";

/** Dependency status vocabulary shared by every probe surface. */
export type DependencyStatus = "healthy" | "degraded" | "unavailable" | "not_configured";

export interface HealthDependencies {
    /** Mandatory: the app cannot serve its workload without MongoDB. */
    readonly database: "up" | "down";
    /** Mandatory after startup (bootstrap order starts it before listening). */
    readonly scheduler: DependencyStatus;
    /**
     * Notification/outbox (M2-T07): `healthy` once the outbox worker job
     * is registered with the scheduler (approved mail handlers active);
     * `not_configured` before registration. Never blocks readiness —
     * email delivery is an optional subsystem the current workload does
     * not depend on. Channel/retention policy beyond approved lifecycle
     * mail stays X-NOT-01 OPEN.
     */
    readonly notifications: DependencyStatus;
    /** Optional object storage: reported for operations, never blocks readiness. */
    readonly storage: DependencyStatus;
    /** Optional upload malware scanner: reported for operations, never blocks readiness. */
    readonly malwareScanner: DependencyStatus;
}

/** Snapshot returned by the readiness probe. */
export interface HealthStatus {
    readonly status: "ok" | "degraded";
    /** Backward-compatible top-level database field. */
    readonly database: "up" | "down";
    readonly dependencies: HealthDependencies;
    readonly uptimeSeconds: number;
    readonly environment: string;
    readonly version: string;
}

const ping_database_timeout_ms = 2_000;

/**
 * Readiness logic, isolated from HTTP so it can be unit-tested directly and
 * reused by other transports (gRPC probes, CLI checks).
 *
 * Ready means: startup completed, shutdown has not begun, and MongoDB
 * answers a ping on the existing connection (no new connection is ever
 * opened for a probe). Optional subsystems are reported, not hidden and
 * not fabricated healthy.
 */
export class GetHealthStatusQuery {
    /** Never throws; a failed ping degrades rather than errors the probe. */
    public static async execute(): Promise<HealthStatus> {
        const database = await GetHealthStatusQuery.pingDatabase();
        const [storage, malwareScanner] = await Promise.all([
            GetHealthStatusQuery.probeStorage(),
            probeMalwareScanner(),
        ]);
        const scheduler: DependencyStatus = jobScheduler.isStarted() ? "healthy" : "not_configured";
        const ready =
            isStartupComplete() &&
            !isShuttingDown() &&
            database === "up" &&
            scheduler === "healthy";

        const notifications: DependencyStatus =
            scheduler === "healthy" && jobScheduler.hasJob("outbox-delivery")
                ? "healthy"
                : "not_configured";

        return {
            status: ready ? "ok" : "degraded",
            database,
            dependencies: {
                database,
                scheduler,
                notifications,
                storage,
                malwareScanner,
            },
            uptimeSeconds: Math.round(process.uptime()),
            environment: env.NODE_ENV,
            version: process.env.npm_package_version ?? "0.0.0",
        };
    }

    /** True when the instance may accept its expected workload. */
    public static async isReady(): Promise<boolean> {
        return (await GetHealthStatusQuery.execute()).status === "ok";
    }

    private static async probeStorage(): Promise<DependencyStatus> {
        if (!mediaStorage.isConfigured()) return "not_configured";
        try {
            await mediaStorage.healthCheck();
            return "healthy";
        } catch {
            logger.warn(
                { reason: "storage health check failed" },
                "readiness dependency check failed",
            );
            return "unavailable";
        }
    }

    private static async pingDatabase(): Promise<"up" | "down"> {
        const connection = mongoose.connection;

        if (connection.readyState !== mongoose.ConnectionStates.connected) return "down";

        const db = connection.db;
        if (!db) {
            // Connected state without a database handle (e.g. mid-connect or
            // after a driver reset). Never report `up` without an answer from
            // the server: an unverified "healthy" is worse than a probe blip.
            logger.warn({ reason: "connection handle unavailable" }, "readiness ping failed");
            return "down";
        }

        try {
            await db.admin().command({ ping: 1 }, { timeoutMS: ping_database_timeout_ms });
            return "up";
        } catch (err) {
            // Connected but ping failed: observable degradation, logged once
            // per probe. A disconnected readyState returns above without
            // noise — that state is already the degraded readiness result,
            // and probing during an outage must not flood the logs.
            logger.warn({ err }, "readiness ping failed");
            return "down";
        }
    }
}
