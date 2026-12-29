#!/usr/bin/env tsx
/**
 * Validates the server environment contract without printing secrets.
 *
 * Run as a deploy preflight after injecting the service's environment:
 *   pnpm env:check
 *
 * Exits non-zero when a required variable is missing, malformed or violates a
 * production guard; prints only the safe summary (mode, port, feature flags).
 */
const main = async (): Promise<number> => {
    try {
        const { env } = await import("@config/env.js");
        console.log("Environment configuration is valid.");
        console.log(
            JSON.stringify({
                nodeEnv: env.NODE_ENV,
                host: env.HOST,
                port: env.PORT,
                indexCheckOnStart: env.INDEX_CHECK_ON_START,
                metricsEnabled: env.METRICS_ENABLED,
                rateLimitStore: env.RATE_LIMIT_STORE,
                trustProxy: env.TRUST_PROXY,
                malwareScannerConfigured:
                    (env.CLAMD_SOCKET?.trim() ?? "") !== "" ||
                    (env.CLAMD_HOST?.trim() ?? "") !== "",
                mediaStorageConfigured: Boolean(
                    env.CLOUDINARY_CLOUD_NAME &&
                    env.CLOUDINARY_API_KEY &&
                    env.CLOUDINARY_API_SECRET,
                ),
                emailConfigured: Boolean(env.SMTP_HOST && env.SMTP_USERNAME && env.SMTP_PASSWORD),
                paymentEnabledProviders: env.PAYMENT_ENABLED_PROVIDERS,
                paymentDefaultProvider: env.PAYMENT_DEFAULT_PROVIDER ?? null,
                shurjopaySandboxConfigured: Boolean(
                    env.SP_ENDPOINT &&
                    env.SP_USERNAME &&
                    env.SP_PASSWORD &&
                    env.SP_PREFIX &&
                    env.SP_RETURN_URL,
                ),
            }),
        );
        return 0;
    } catch (error) {
        console.error(error instanceof Error ? error.message : "Environment validation failed.");
        return 1;
    }
};

process.exit(await main());
