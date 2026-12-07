import js from "@eslint/js";
import json from "@eslint/json";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";
import eslintConfigPrettier from "eslint-config-prettier";

export default defineConfig(
    // Explicit global ignores: build output, deps, coverage, generated artifacts.
    globalIgnores([
        "node_modules/**",
        "dist/**",
        "dist-test/**",
        "coverage/**",
        "docs/**",
        "*.config.{js,cjs,mjs}",
    ]),

    // ── Shared baseline for every JS/TS file ────────────────────────────────
    {
        files: ["**/*.{js,mjs,cjs,ts,mts,cts}"],
        languageOptions: {
            globals: globals.node,
            ecmaVersion: "latest",
            sourceType: "module",
        },
        extends: [js.configs.recommended],
    },

    // ── Application code: full type-aware linting ───────────────────────────
    // `projectService` resolves the nearest tsconfig.json, which includes
    // `server.ts`, `src/**` and `tests/**`.
    {
        files: ["src/**/*.{ts,mts,cts}", "server.ts"],
        extends: [tseslint.configs.recommendedTypeChecked, tseslint.configs.stylisticTypeChecked],
        languageOptions: {
            parserOptions: {
                projectService: true,
                tsconfigRootDir: import.meta.dirname,
            },
        },
        rules: {
            // Classes are the house style; require explicit member visibility.
            "@typescript-eslint/explicit-member-accessibility": [
                "warn",
                { accessibility: "explicit", overrides: { constructors: "no-public" } },
            ],
            // Unused args are common in Express signatures (`_req`, `_next`).
            "@typescript-eslint/no-unused-vars": [
                "warn",
                {
                    argsIgnorePattern: "^_",
                    varsIgnorePattern: "^_",
                    caughtErrorsIgnorePattern: "^_",
                },
            ],
            // Enforce `import type` — required by verbatimModuleSyntax.
            "@typescript-eslint/consistent-type-imports": [
                "warn",
                { prefer: "type-imports", fixStyle: "inline-type-imports" },
            ],
            "@typescript-eslint/no-import-type-side-effects": "warn",
            // Async correctness.
            "@typescript-eslint/no-floating-promises": "warn",
            "@typescript-eslint/no-misused-promises": [
                "warn",
                { checksVoidReturn: { arguments: false } },
            ],
            "@typescript-eslint/restrict-template-expressions": [
                "warn",
                { allowNumber: true, allowBoolean: true },
            ],
            // `console` is banned in request paths; pino is mandatory.
            "no-console": "warn",
            eqeqeq: ["warn", "smart"],
            "prefer-const": "warn",
        },
    },

    // ── Tests & tooling configs: non-type-aware ─────────────────────────────
    // They are type-checked by `tsc -p tsconfig.test.json`, but ESLint runs
    // them without project info (vitest.config.ts is not in a TS project).
    {
        files: ["tests/**/*.ts", "*.config.ts", "scripts/**/*.ts"],
        extends: [tseslint.configs.recommended],
        rules: {
            "@typescript-eslint/no-unused-vars": [
                "warn",
                {
                    argsIgnorePattern: "^_",
                    varsIgnorePattern: "^_",
                    caughtErrorsIgnorePattern: "^_",
                },
            ],
            "@typescript-eslint/consistent-type-imports": [
                "warn",
                { prefer: "type-imports", fixStyle: "inline-type-imports" },
            ],
            "no-console": "off",
        },
    },

    // ── JSON / JSONC ────────────────────────────────────────────────────────
    // tsconfig files are JSONC (TypeScript allows comments); lint them as such.
    {
        files: ["tsconfig*.json"],
        language: "json/jsonc",
        plugins: { json },
        extends: [json.configs.recommended],
    },
    {
        files: ["**/*.json"],
        ignores: ["tsconfig*.json"],
        language: "json/json",
        plugins: { json },
        extends: [json.configs.recommended],
    },
    {
        files: ["**/*.jsonc"],
        language: "json/jsonc",
        plugins: { json },
        extends: [json.configs.recommended],
    },

    // Must stay last: disables rules that fight Prettier.
    eslintConfigPrettier,
);
