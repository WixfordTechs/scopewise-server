#!/usr/bin/env node
/**
 * Validates that type packages are installed **and** consistent with the runtime.
 *
 * Why this exists: a missing or mismatched `@types/*` package does **not** break
 * `tsc`. The affected imports silently degrade to `any`, and the real symptom
 * appears much later in typed lint — for example:
 *
 *   - `@typescript-eslint/no-unsafe-call` on `app.use(compression())`
 *   - `@typescript-eslint/await-thenable` ("Unexpected iterable of non-Promise
 *     values") on a perfectly valid `Promise.race([...])`
 *
 * Both point at innocent code while the cause is the installed types. Catching
 * it here turns a confusing 20-minute hunt into an obvious install error.
 *
 * Checks performed:
 *   1. every declared `@types/*` package is installed;
 *   2. `@types/node` major version matches the Node major we target.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Installed version of `packageName`, or `undefined` when absent. */
const installedVersion = (packageName) => {
    try {
        return readJson(join(root, "node_modules", packageName, "package.json")).version;
    } catch {
        return undefined;
    }
};

const major = (version) => Number.parseInt(version.split(".")[0] ?? "0", 10);

const pkg = readJson(join(root, "package.json"));
const { devDependencies = {}, engines = {} } = pkg;

const problems = [];

// ── 1. Declared type packages must be installed ────────────────────────────
const declaredTypes = Object.keys(devDependencies).filter((name) => name.startsWith("@types/"));
const missing = declaredTypes.filter((name) => installedVersion(name) === undefined);

if (missing.length > 0) {
    problems.push({
        title: "Type packages declared in package.json are not installed:",
        items: missing.map((name) => `${name} (expected in node_modules)`),
        advice: "Run `pnpm install` (without --prod), then rebuild.",
    });
}

// ── 2. @types/node must match the runtime we support ──────────────────────
const typesNode = installedVersion("@types/node");
const engineRange = engines.node ?? "";

if (typesNode !== undefined && engineRange.length > 0) {
    // Extract the upper bound from a range like ">=22.0.0 <25".
    const upperMatch = /<\s*(\d+)/.exec(engineRange);
    const upper = upperMatch ? Number.parseInt(upperMatch[1], 10) : undefined;
    const typesMajor = major(typesNode);

    // The supported ceiling is `upper - 1`, e.g. "<25" means up to Node 24.
    const ceiling = upper !== undefined ? upper - 1 : undefined;

    if (ceiling !== undefined && typesMajor > ceiling) {
        problems.push({
            title: "@types/node is newer than the Node version this project supports:",
            items: [
                `@types/node  = ${typesNode} (major ${typesMajor})`,
                `engines.node = "${engineRange}" (max major ${ceiling})`,
            ],
            advice:
                `Install matching types with \`pnpm add -D @types/node@^${ceiling}\`.\n` +
                "  Types newer than the runtime can describe APIs that do not exist,\n" +
                "  and produce misleading typed-lint errors.",
        });
    }
}

if (problems.length > 0) {
    console.error(
        [
            "",
            ...problems.flatMap(({ title, items, advice }) => [
                `✖ ${title}`,
                ...items.map((item) => `    - ${item}`),
                "",
                `  ${advice}`,
                "",
            ]),
        ].join("\n"),
    );
    process.exit(1);
}

console.log(
    `✓ ${declaredTypes.length} type packages installed` +
        (typesNode ? ` (@types/node ${typesNode} matches engines.node)` : ""),
);
