import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { inject } from "vitest";

export interface IsolatedDb {
    readonly uri: string;
    readonly dbName: string;
    readonly cleanup: () => Promise<void>;
    /** Reconnects to the same isolated database (failure/recovery tests). */
    readonly reconnect: () => Promise<void>;
}

/**
 * Connects mongoose to the suite's replica set using a database name unique to
 * the calling test file, and returns a cleanup that drops it and disconnects.
 * `reconnect` re-opens the same database after a deliberate disconnect, so
 * recovery tests prove readiness flips back without an application restart.
 */
export async function connectIsolatedDb(label: string): Promise<() => Promise<void>> {
    const { cleanup } = await connectIsolatedDbWithHandle(label);
    return cleanup;
}

export async function connectIsolatedDbWithHandle(label: string): Promise<IsolatedDb> {
    const uri = inject("mongoUri");
    const dbName = `sw_${label}_${randomBytes(4).toString("hex")}`;
    await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 10_000 });
    return {
        uri,
        dbName,
        cleanup: async () => {
            await mongoose.connection.dropDatabase();
            await mongoose.disconnect();
        },
        reconnect: async () => {
            await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 10_000 });
        },
    };
}
