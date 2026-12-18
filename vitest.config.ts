import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Resolve `@config/*` style aliases to their source locations.
 *
 * Kept in sync with `tsconfig.json` `paths`. Tests import the same specifiers as
 * production code so a broken alias fails the suite, not just the build.
 */
export const alias = {
    "@app": fileURLToPath(new URL("./src/app.ts", import.meta.url)),
    "@config": fileURLToPath(new URL("./src/config", import.meta.url)),
    "@middleware": fileURLToPath(new URL("./src/middleware", import.meta.url)),
    "@modules": fileURLToPath(new URL("./src/modules", import.meta.url)),
    "@repositories": fileURLToPath(new URL("./src/repositories", import.meta.url)),
    "@routes": fileURLToPath(new URL("./src/routes", import.meta.url)),
    "@shared": fileURLToPath(new URL("./src/shared", import.meta.url)),
    "@utils": fileURLToPath(new URL("./src/utils", import.meta.url)),
};

export default defineConfig({
    resolve: { alias },
    test: {
        environment: "node",
        globals: false,
        // CI runners share CPU; the app/OpenAPI import and Mongoose setup can exceed the 5s/10s defaults.
        testTimeout: 20_000,
        hookTimeout: 30_000,
        // `src/config/env.ts` validates process.env at import time, so the
        // suite environment must exist before any module is imported.
        env: {
            NODE_ENV: "test",
            PORT: "5001",
            MONGODB_URI: "mongodb://127.0.0.1:27017/scopewise_test",
            LOG_LEVEL: "fatal",
            STAFF_BFF_SECRET: "test-bff-secret-0123456789-abcdefghijkl",
            USER_BFF_SECRET: "test-user-bff-secret-0123456789-abcdefgh",
            GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
            RATE_LIMIT_MAX: "10000",
        },
        setupFiles: ["./tests/setup.ts"],
        include: ["tests/**/*.test.ts"],
        // Real-MongoDB tests run separately via `pnpm test:db` (vitest.db.config.ts).
        exclude: ["tests/db/**", "node_modules/**"],
        // Each file gets its own module registry so env/cache state is isolated.
        isolate: true,
        clearMocks: true,
        restoreMocks: true,
        coverage: {
            provider: "v8",
            reporter: ["text", "html", "lcov"],
            include: ["src/**/*.ts"],
            exclude: ["src/**/*.d.ts", "src/modules/**/models/**"],
            thresholds: {
                lines: 60,
                functions: 60,
                branches: 55,
                statements: 60,
            },
        },
    },
});
