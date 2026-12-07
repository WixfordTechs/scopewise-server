/**
 * Prettier is the single source of truth for formatting.
 * ESLint (see eslint.config.ts) delegates all layout decisions here via
 * eslint-config-prettier, so the two tools can never disagree.
 *
 * @type {import("prettier").Config}
 */
const config = {
    printWidth: 100,
    tabWidth: 4,
    useTabs: false,
    semi: true,
    singleQuote: false,
    quoteProps: "as-needed",
    bracketSpacing: true,
    bracketSameLine: false,
    arrowParens: "always",
    endOfLine: "lf",
    // trailingComma defaults to "all" since Prettier 3 — left implicit.
    overrides: [
        {
            files: ["*.{json,jsonc,yml,yaml,md}"],
            options: { tabWidth: 2 },
        },
    ],
};

export default config;
