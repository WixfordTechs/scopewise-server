#!/usr/bin/env tsx
/**
 * Writes the OpenAPI document to disk.
 *
 * Run in CI and commit the result (or upload it as a release asset) so client
 * SDKs can be generated from a stable, reviewed artifact:
 *
 *   pnpm openapi:generate   → docs/openapi.json
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const outputPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "docs", "openapi.json");

const main = async (): Promise<void> => {
    // Ensure env validation passes before importing the app graph.
    process.env.NODE_ENV ??= "test";
    process.env.MONGODB_URI ??= "mongodb://127.0.0.1:27017/openapi_generation";
    process.env.LOG_LEVEL ??= "silent";

    const { buildOpenApiDocument } = await import("../src/routes/docs.routes.js");

    const document = buildOpenApiDocument();
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");

    const pathCount = Object.keys(document.paths ?? {}).length;
    console.log(`Wrote ${outputPath} (${pathCount} paths)`);
};

main().catch((error: unknown) => {
    console.error("Failed to generate the OpenAPI document:", error);
    process.exitCode = 1;
});
