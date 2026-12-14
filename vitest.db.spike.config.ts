import { defineConfig } from "vitest/config";
import { alias } from "./vitest.config.js";

/**
 * Spike suite (`pnpm test:db:spike`): investigations that need MongoDB test commands
 * (`enableTestCommands=1`, fail points) or killable child processes. Each spike file starts
 * and stops its OWN mongod; there is deliberately no globalSetup, and the regular
 * `pnpm test:db` suite (vitest.db.config.ts) excludes tests/db/spike/** and never depends on
 * fail points. Requires MongoDB 8.x (MONGOMS_VERSION, default 8.2.6) as a replica set.
 */
export default defineConfig({
    resolve: { alias },
    test: {
        environment: "node",
        globals: false,
        env: {
            NODE_ENV: "test",
            PORT: "5001",
            MONGODB_URI: "mongodb://127.0.0.1:1/never_connected",
            LOG_LEVEL: "fatal",
            STAFF_BFF_SECRET: "test-bff-secret-0123456789-abcdefghijkl",
            USER_BFF_SECRET: "test-user-bff-secret-0123456789-abcdefgh",
            GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
            // real RequestTimeoutMiddleware budget, shortened so the timeout path is testable
            REQUEST_TIMEOUT_MS: "1200",
        },
        setupFiles: ["./tests/setup.ts"],
        include: ["tests/db/spike/**/*.db.test.ts"],
        testTimeout: 60_000,
        hookTimeout: 180_000,
        fileParallelism: false,
    },
});
