import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { inject } from "vitest";

/**
 * Connects mongoose to the suite's replica set using a database name unique to
 * the calling test file, and returns a function that drops it and disconnects.
 */
export async function connectIsolatedDb(label: string): Promise<() => Promise<void>> {
    const uri = inject("mongoUri");
    const dbName = `sw_${label}_${randomBytes(4).toString("hex")}`;
    await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 10_000 });
    return async () => {
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    };
}
