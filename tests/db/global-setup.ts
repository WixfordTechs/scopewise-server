import { MongoMemoryReplSet } from "mongodb-memory-server";
import type { TestProject } from "vitest/node";

/**
 * Starts one throwaway single-node MongoDB **replica set** for the whole DB
 * suite and hands its URI to the test files through `inject("mongoUri")`.
 *
 * Isolation guarantees:
 * - mongod is spawned by this process on a random free port, bound to
 *   127.0.0.1, with a private temporary data directory. It never touches the
 *   developer's own MongoDB (default port 27017) or any `MONGODB_URI`.
 * - It is stopped, and its data directory removed, in the teardown below.
 *
 * A replica set (not a standalone) is required so transactions can be tested.
 * mongod binary: `MONGOMS_SYSTEM_BINARY` (a local mongod) or
 * `MONGOMS_DOWNLOAD_DIR` (a cache directory) may be set to avoid a download.
 */
let replSet: MongoMemoryReplSet | undefined;

export async function setup(project: TestProject): Promise<void> {
    replSet = await MongoMemoryReplSet.create({
        binary: { version: process.env.MONGOMS_VERSION ?? "8.2.6" },
        replSet: { count: 1, storageEngine: "wiredTiger", ip: "127.0.0.1" },
    });
    const uri = replSet.getUri();
    const { port } = new URL(uri);
    if (port === "27017") {
        throw new Error("Refusing to run DB tests against the default MongoDB port");
    }
    project.provide("mongoUri", uri);
}

export async function teardown(): Promise<void> {
    await replSet?.stop({ doCleanup: true, force: true });
    replSet = undefined;
}

declare module "vitest" {
    export interface ProvidedContext {
        mongoUri: string;
    }
}
