import { defineConfig } from "vitest/config";
import { alias } from "./vitest.config.js";

/**
 * Real-MongoDB suite (`pnpm test:db`): replica-set integration tests.
 * The default `pnpm test` excludes `tests/db/**` and never opens a database.
 * Standalone on purpose: merging with the base config would concatenate
 * `include`/`exclude` and re-run the unit suite.
 */
export default defineConfig({
    resolve: { alias },
    test: {
        environment: "node",
        globals: false,
        // `src/config/env.ts` validates process.env at import time. This URI is a
        // placeholder that is never connected to; the suite uses inject("mongoUri").
        env: {
            NODE_ENV: "test",
            PORT: "5001",
            MONGODB_URI: "mongodb://127.0.0.1:1/never_connected",
            LOG_LEVEL: "fatal",
            STAFF_BFF_SECRET: "test-bff-secret-0123456789-abcdefghijkl",
            USER_BFF_SECRET: "test-user-bff-secret-0123456789-abcdefgh",
            GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
        },
        setupFiles: ["./tests/setup.ts"],
        include: ["tests/db/**/*.db.test.ts"],
        // Spike suites need MongoDB test commands (fail points); they run via `pnpm test:db:spike` only.
        exclude: ["tests/db/spike/**", "node_modules/**"],
        globalSetup: ["./tests/db/global-setup.ts"],
        testTimeout: 30_000,
        hookTimeout: 120_000, // first run may download a mongod binary
        fileParallelism: false,
    },
});
