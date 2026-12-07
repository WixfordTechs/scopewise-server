import { envSchema, type RawEnv } from "@config/env/schema.js";

/** A missing or malformed environment; carries the offending variable names. */
export class EnvironmentValidationError extends Error {
    public readonly issues: readonly { readonly path: string; readonly message: string }[];

    constructor(issues: readonly { readonly path: string; readonly message: string }[]) {
        const summary = issues.map((issue) => `  - ${issue.path}: ${issue.message}`).join("\n");
        super(`Invalid environment variables:\n${summary}`);
        this.name = "EnvironmentValidationError";
        this.issues = issues;
    }
}

/**
 * Validated, immutable process configuration.
 *
 * Parsing happens once at module load. A failure throws instead of calling
 * `process.exit`, so the bootstrap (or a test) decides how to react.
 */
export type Env = Readonly<
    RawEnv & {
        readonly isDevelopment: boolean;
        readonly isTest: boolean;
        readonly isProduction: boolean;
    }
>;

const parseEnv = (source: NodeJS.ProcessEnv): Env => {
    const parsed = envSchema.safeParse(source);
    if (!parsed.success) {
        throw new EnvironmentValidationError(
            parsed.error.issues.map((issue) => ({
                path: issue.path.join(".") || "(root)",
                message: issue.message,
            })),
        );
    }

    const data = parsed.data;
    return Object.freeze({
        ...data,
        isDevelopment: data.NODE_ENV === "development",
        isTest: data.NODE_ENV === "test",
        isProduction: data.NODE_ENV === "production",
    });
};

export const env: Env = parseEnv(process.env);
