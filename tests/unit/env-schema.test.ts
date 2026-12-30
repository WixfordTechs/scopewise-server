import { describe, expect, it } from "vitest";
import { envSchema } from "@config/env/schema.js";

const base = { MONGODB_URI: "mongodb://127.0.0.1:27017/scopewise_test" };

const cloudinary = {
    CLOUDINARY_CLOUD_NAME: "test-cloud",
    CLOUDINARY_API_KEY: "test-key",
    CLOUDINARY_API_SECRET: "test-secret",
};

describe("envSchema upload concurrency", () => {
    it("defaults upload concurrency to four and rejects values that would disable or weaken the bound", () => {
        expect(envSchema.parse(base).UPLOAD_CONCURRENCY).toBe(4);
        expect(envSchema.parse({ ...base, UPLOAD_CONCURRENCY: "1" }).UPLOAD_CONCURRENCY).toBe(1);
        expect(envSchema.parse({ ...base, UPLOAD_CONCURRENCY: "16" }).UPLOAD_CONCURRENCY).toBe(16);
        for (const invalid of ["0", "-1", "17", "2.5", "abc", "4x"]) {
            expect(
                envSchema.safeParse({ ...base, UPLOAD_CONCURRENCY: invalid }).success,
                invalid,
            ).toBe(false);
        }
    });
});

describe("envSchema media", () => {
    it("leaves Cloudinary disabled when the trio is unset", () => {
        const parsed = envSchema.parse(base);

        expect(parsed.CLOUDINARY_CLOUD_NAME).toBeUndefined();
        expect(parsed.CLOUDINARY_FOLDER).toBe("scopewise");
        expect(parsed.MEDIA_CLEANUP_INTERVAL_MS).toBe(900_000);
    });

    it("accepts a complete credential trio", () => {
        const parsed = envSchema.parse({ ...base, ...cloudinary });

        expect(parsed.CLOUDINARY_CLOUD_NAME).toBe("test-cloud");
        expect(parsed.CLOUDINARY_API_KEY).toBe("test-key");
    });

    it("rejects a partial trio with one clear message", () => {
        const result = envSchema.safeParse({ ...base, CLOUDINARY_CLOUD_NAME: "test-cloud" });

        expect(result.success).toBe(false);
        if (!result.success) {
            expect(result.error.issues.map((issue) => issue.message)).toContain(
                "CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET must be set together",
            );
        }
    });

    it("rejects unsafe folder paths", () => {
        for (const folder of ["../scopewise", "scopewise/media/", "scopewise media"]) {
            expect(envSchema.safeParse({ ...base, CLOUDINARY_FOLDER: folder }).success).toBe(false);
        }
    });

    it("accepts a nested folder and parses the cleanup interval", () => {
        const parsed = envSchema.parse({
            ...base,
            CLOUDINARY_FOLDER: "scopewise/uploads",
            MEDIA_CLEANUP_INTERVAL_MS: "30m",
        });

        expect(parsed.CLOUDINARY_FOLDER).toBe("scopewise/uploads");
        expect(parsed.MEDIA_CLEANUP_INTERVAL_MS).toBe(1_800_000);
    });
});

describe("envSchema malware scanning (X-FILE-01)", () => {
    it("defaults the clamd port and timeout when nothing is configured", () => {
        const parsed = envSchema.parse(base);
        expect(parsed.CLAMD_SOCKET).toBeUndefined();
        expect(parsed.CLAMD_HOST).toBeUndefined();
        expect(parsed.CLAMD_PORT).toBe(3310);
        expect(parsed.CLAMD_TIMEOUT_MS).toBe(10_000);
    });

    it("accepts a Unix socket or a TCP host with a port, and rejects both together", () => {
        const socket = envSchema.parse({ ...base, CLAMD_SOCKET: "/var/run/clamav/clamd.ctl" });
        expect(socket.CLAMD_SOCKET).toBe("/var/run/clamav/clamd.ctl");

        const tcp = envSchema.parse({
            ...base,
            CLAMD_HOST: "127.0.0.1",
            CLAMD_PORT: "3311",
            CLAMD_TIMEOUT_MS: "5s",
        });
        expect(tcp.CLAMD_HOST).toBe("127.0.0.1");
        expect(tcp.CLAMD_PORT).toBe(3311);
        expect(tcp.CLAMD_TIMEOUT_MS).toBe(5_000);

        const both = envSchema.safeParse({
            ...base,
            CLAMD_SOCKET: "/var/run/clamav/clamd.ctl",
            CLAMD_HOST: "127.0.0.1",
        });
        expect(both.success).toBe(false);
        if (!both.success) {
            expect(both.error.issues.map((issue) => issue.message)).toContain(
                "Set either CLAMD_SOCKET or CLAMD_HOST/CLAMD_PORT, not both",
            );
        }
    });
});

describe("envSchema PDF rendering", () => {
    it("defaults Chromium concurrency to two and enforces a safe range", () => {
        const parsed = envSchema.parse(base);
        expect(parsed.PDF_RENDER_CONCURRENCY).toBe(2);
        expect(
            envSchema.parse({ ...base, PDF_RENDER_CONCURRENCY: "4" }).PDF_RENDER_CONCURRENCY,
        ).toBe(4);
        expect(envSchema.safeParse({ ...base, PDF_RENDER_CONCURRENCY: "0" }).success).toBe(false);
        expect(envSchema.safeParse({ ...base, PDF_RENDER_CONCURRENCY: "9" }).success).toBe(false);
    });
});

describe("envSchema push", () => {
    it("leaves Firebase disabled when the trio is unset", () => {
        const parsed = envSchema.parse(base);

        expect(parsed.FIREBASE_PROJECT_ID).toBeUndefined();
        expect(parsed.FIREBASE_CLIENT_EMAIL).toBeUndefined();
        expect(parsed.FIREBASE_PRIVATE_KEY).toBeUndefined();
    });

    it("accepts a complete service account", () => {
        const parsed = envSchema.parse({
            ...base,
            FIREBASE_PROJECT_ID: "test-project",
            FIREBASE_CLIENT_EMAIL: "firebase@test-project.iam.gserviceaccount.com",
            FIREBASE_PRIVATE_KEY:
                "-----BEGIN PRIVATE KEY-----\\nkey\\n-----END PRIVATE KEY-----\\n",
        });

        expect(parsed.FIREBASE_PROJECT_ID).toBe("test-project");
    });

    it("rejects a partial service account", () => {
        const result = envSchema.safeParse({ ...base, FIREBASE_PROJECT_ID: "test-project" });

        expect(result.success).toBe(false);
        if (!result.success) {
            expect(result.error.issues.map((issue) => issue.message)).toContain(
                "FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY must be set together",
            );
        }
    });
});

describe("envSchema email", () => {
    it("rejects a partial SMTP group", () => {
        const result = envSchema.safeParse({ ...base, SMTP_HOST: "smtp.gmail.com" });

        expect(result.success).toBe(false);
        if (!result.success) {
            expect(result.error.issues.map((issue) => issue.message)).toContain(
                "SMTP_HOST, SMTP_USERNAME and SMTP_PASSWORD must be set together",
            );
        }
    });

    it("accepts a full SMTP group and defaults the port", () => {
        const parsed = envSchema.parse({
            ...base,
            SMTP_HOST: "smtp.gmail.com",
            SMTP_USERNAME: "user@example.com",
            SMTP_PASSWORD: "app-password",
        });

        expect(parsed.SMTP_PORT).toBe(587);
        expect(parsed.SMTP_SECURE).toBe(false);
    });

    it("rejects implicit TLS port 465 with TLS disabled", () => {
        // Plaintext against 465 always fails at send time; catch it at boot.
        const result = envSchema.safeParse({ ...base, SMTP_PORT: "465" });

        expect(result.success).toBe(false);
        if (!result.success) {
            expect(result.error.issues.map((issue) => issue.message)).toContain(
                "SMTP_SECURE must be true for SMTP_PORT 465 (implicit TLS)",
            );
            expect(result.error.issues.map((issue) => issue.path.join("."))).toContain(
                "SMTP_SECURE",
            );
        }
    });

    it("accepts port 465 with implicit TLS enabled", () => {
        const parsed = envSchema.parse({ ...base, SMTP_PORT: "465", SMTP_SECURE: "true" });

        expect(parsed.SMTP_PORT).toBe(465);
        expect(parsed.SMTP_SECURE).toBe(true);
    });

    it("accepts an explicit STARTTLS configuration on 587", () => {
        const parsed = envSchema.parse({ ...base, SMTP_PORT: "587", SMTP_SECURE: "false" });

        expect(parsed.SMTP_PORT).toBe(587);
        expect(parsed.SMTP_SECURE).toBe(false);
    });
});

describe("envSchema basics", () => {
    it("requires a MongoDB URI", () => {
        expect(envSchema.safeParse({}).success).toBe(false);
    });

    it("defaults runtime settings", () => {
        const parsed = envSchema.parse(base);

        expect(parsed.NODE_ENV).toBe("development");
        expect(parsed.PORT).toBe(5_000);
        expect(parsed.REQUEST_TIMEOUT_MS).toBe(15_000);
    });
});

describe("envSchema customer auth", () => {
    const production = {
        ...base,
        NODE_ENV: "production",
        WEB_APP_URL: "https://app.example.com",
        ADMIN_APP_URL: "https://admin.example.com",
        STAFF_ALLOWED_EMAIL_DOMAINS: "scopewise.app",
        STAFF_BFF_SECRET: "x".repeat(32),
        USER_BFF_SECRET: "y".repeat(32),
        STAFF_2FA_ENCRYPTION_KEY: "k".repeat(32),
        AUDIT_EMAIL_HASH_KEY: "h".repeat(32),
    };

    it("does not need Turnstile outside production", () => {
        expect(envSchema.safeParse(base).success).toBe(true);
    });

    it("requires the Turnstile secret in production", () => {
        const result = envSchema.safeParse(production);
        expect(result.success).toBe(false);
        if (!result.success) {
            expect(result.error.issues.map((issue) => issue.message)).toContain(
                "TURNSTILE_SECRET_KEY is required in production",
            );
        }
        expect(envSchema.safeParse({ ...production, TURNSTILE_SECRET_KEY: "secret" }).success).toBe(
            true,
        );
    });
    it("allows an explicit CAPTCHA_ENFORCE override without disabling production", () => {
        const messages = (input: object) => {
            const result = envSchema.safeParse(input);
            return result.success ? [] : result.error.issues.map((issue) => issue.message);
        };
        expect(envSchema.safeParse({ ...base, CAPTCHA_ENFORCE: "true" }).success).toBe(false);
        expect(
            envSchema.safeParse({
                ...base,
                CAPTCHA_ENFORCE: "true",
                TURNSTILE_SECRET_KEY: "test-secret",
            }).success,
        ).toBe(true);
        expect(
            messages({
                ...production,
                TURNSTILE_SECRET_KEY: "test-secret",
                CAPTCHA_ENFORCE: "false",
            }),
        ).toContain("CAPTCHA_ENFORCE cannot be false in production");
        expect(
            messages({
                ...production,
                TURNSTILE_SECRET_KEY: "test-secret",
                CAPTCHA_ENFORCE: "true",
            }),
        ).toEqual([]);
        expect(
            envSchema.parse({ ...base, TURNSTILE_EXPECTED_HOSTNAMES: "a.example,b.example" }),
        ).toMatchObject({ TURNSTILE_EXPECTED_HOSTNAMES: ["a.example", "b.example"] });
    });
});

describe("envSchema staff two-factor", () => {
    const production = {
        ...base,
        NODE_ENV: "production",
        WEB_APP_URL: "https://app.example.com",
        ADMIN_APP_URL: "https://admin.example.com",
        STAFF_BFF_SECRET: "x".repeat(32),
        USER_BFF_SECRET: "y".repeat(32),
        TURNSTILE_SECRET_KEY: "secret",
        STAFF_ALLOWED_EMAIL_DOMAINS: "example.com",
    };
    const messages = (input: object) => {
        const result = envSchema.safeParse(input);
        return result.success ? [] : result.error.issues.map((issue) => issue.message);
    };

    it("needs an audit email hash key in production", () => {
        const full = {
            ...production,
            STAFF_2FA_ENCRYPTION_KEY: "k".repeat(32),
            AUDIT_EMAIL_HASH_KEY: "h".repeat(32),
        };
        expect(messages(full)).toEqual([]);
        expect(messages({ ...full, AUDIT_EMAIL_HASH_KEY: undefined })).toContain(
            "AUDIT_EMAIL_HASH_KEY is required in production",
        );
        expect(messages({ ...full, AUDIT_EMAIL_HASH_KEY: "short" })).not.toEqual([]);
    });

    it("needs an encryption key in production", () => {
        expect(messages(production)).toContain(
            "STAFF_2FA_ENCRYPTION_KEY is required in production",
        );
        expect(
            messages({
                ...production,
                STAFF_2FA_ENCRYPTION_KEY: "k".repeat(32),
                AUDIT_EMAIL_HASH_KEY: "h".repeat(32),
            }),
        ).toEqual([]);
    });

    it("cannot be switched off in production, and is optional elsewhere", () => {
        const withKey = {
            ...production,
            STAFF_2FA_ENCRYPTION_KEY: "k".repeat(32),
            AUDIT_EMAIL_HASH_KEY: "h".repeat(32),
        };
        expect(messages({ ...withKey, STAFF_2FA_REQUIRED: "false" })).toContain(
            "STAFF_2FA_REQUIRED cannot be false in production",
        );
        expect(messages({ ...withKey, STAFF_2FA_REQUIRED: "true" })).toEqual([]);
        expect(envSchema.safeParse({ ...base, STAFF_2FA_REQUIRED: "" }).success).toBe(true);
    });
});

describe("envSchema production hardening (PR1)", () => {
    const production = {
        ...base,
        NODE_ENV: "production",
        WEB_APP_URL: "https://app.example.com",
        ADMIN_APP_URL: "https://admin.example.com",
        STAFF_ALLOWED_EMAIL_DOMAINS: "example.com",
        STAFF_BFF_SECRET: "x".repeat(32),
        USER_BFF_SECRET: "y".repeat(32),
        TURNSTILE_SECRET_KEY: "secret",
        STAFF_2FA_ENCRYPTION_KEY: "k".repeat(32),
        AUDIT_EMAIL_HASH_KEY: "h".repeat(32),
    };
    const messages = (input: object) => {
        const result = envSchema.safeParse(input);
        return result.success ? [] : result.error.issues.map((issue) => issue.message);
    };

    it("requires https application URLs in production", () => {
        expect(messages({ ...production, WEB_APP_URL: "http://localhost:5014" })).toContain(
            "WEB_APP_URL must be https in production",
        );
        expect(messages({ ...production, ADMIN_APP_URL: "http://localhost:5015" })).toContain(
            "ADMIN_APP_URL must be https in production",
        );
        expect(messages(production)).toEqual([]);
    });

    it("rejects wildcard or plain-http CORS origins", () => {
        expect(messages({ ...base, CORS_ORIGINS: "*" })).toContain(
            "CORS_ORIGINS entries must be explicit http(s) origins, never *",
        );
        expect(messages({ ...production, CORS_ORIGINS: "http://app.example.com" })).toContain(
            "CORS_ORIGINS must use https in production",
        );
        expect(messages({ ...production, CORS_ORIGINS: "https://app.example.com" })).toEqual([]);
    });
});

describe("envSchema ShurjoPay sandbox (local only)", () => {
    const sandbox = {
        ...base,
        SP_ENDPOINT: "https://sandbox.shurjopayment.com",
        SP_USERNAME: "sp_sandbox",
        SP_PASSWORD: "public-sandbox-test-value",
        SP_PREFIX: "NOK",
        SP_RETURN_URL: "http://localhost:5014/payments/shurjopay/return",
    };
    const messages = (input: object) => {
        const result = envSchema.safeParse(input);
        return result.success ? [] : result.error.issues.map((issue) => issue.message);
    };

    it("leaves the sandbox payment group unset by default", () => {
        const parsed = envSchema.parse(base);
        expect(parsed.SP_ENDPOINT).toBeUndefined();
        expect(parsed.SP_USERNAME).toBeUndefined();
        expect(parsed.SP_PASSWORD).toBeUndefined();
        expect(parsed.SP_PREFIX).toBeUndefined();
        expect(parsed.SP_RETURN_URL).toBeUndefined();
    });

    it("accepts a complete local sandbox group with the official sandbox endpoint", () => {
        const parsed = envSchema.parse(sandbox);
        expect(parsed.SP_ENDPOINT).toBe("https://sandbox.shurjopayment.com");
        expect(parsed.SP_PREFIX).toBe("NOK");
        expect(parsed.SP_RETURN_URL).toBe("http://localhost:5014/payments/shurjopay/return");
    });

    it("rejects partial groups, live endpoints, non-local return URLs and short/long prefixes", () => {
        expect(messages({ ...base, SP_ENDPOINT: "https://sandbox.shurjopayment.com" })).toContain(
            "SP_ENDPOINT, SP_USERNAME, SP_PASSWORD, SP_PREFIX and SP_RETURN_URL must be set together",
        );
        expect(messages({ ...sandbox, SP_ENDPOINT: "https://engine.shurjopayment.com" })).toContain(
            "SP_ENDPOINT must be the ShurjoPay sandbox endpoint (https://sandbox.shurjopayment.com)",
        );
        expect(messages({ ...sandbox, SP_RETURN_URL: "https://app.example.com/return" })).toContain(
            "SP_RETURN_URL must point to the local web app (localhost or 127.0.0.1)",
        );
        expect(messages({ ...sandbox, SP_PREFIX: "TOOLONG" })).not.toEqual([]);
    });

    it("never allows the sandbox group in production", () => {
        const production = {
            ...base,
            NODE_ENV: "production",
            WEB_APP_URL: "https://app.example.com",
            ADMIN_APP_URL: "https://admin.example.com",
            STAFF_ALLOWED_EMAIL_DOMAINS: "example.com",
            STAFF_BFF_SECRET: "x".repeat(32),
            USER_BFF_SECRET: "y".repeat(32),
            TURNSTILE_SECRET_KEY: "turnstile-test-value",
            STAFF_2FA_ENCRYPTION_KEY: "k".repeat(32),
            AUDIT_EMAIL_HASH_KEY: "h".repeat(32),
            ...sandbox,
        };
        expect(messages(production)).toContain(
            "ShurjoPay sandbox configuration is not allowed in production",
        );
    });

    it("defaults provider selection to empty enabled list and no default", () => {
        const parsed = envSchema.parse(base);
        expect(parsed.PAYMENT_ENABLED_PROVIDERS).toEqual([]);
        expect(parsed.PAYMENT_DEFAULT_PROVIDER).toBeUndefined();
    });

    it("accepts an enabled/default provider that has a complete sandbox group", () => {
        const parsed = envSchema.parse({
            ...sandbox,
            PAYMENT_ENABLED_PROVIDERS: "shurjopay",
            PAYMENT_DEFAULT_PROVIDER: "shurjopay",
        });
        expect(parsed.PAYMENT_ENABLED_PROVIDERS).toEqual(["shurjopay"]);
        expect(parsed.PAYMENT_DEFAULT_PROVIDER).toBe("shurjopay");
    });

    it("rejects unknown provider ids and selection without the provider's group", () => {
        expect(messages({ ...base, PAYMENT_ENABLED_PROVIDERS: "unknownpay" })).not.toEqual([]);
        expect(messages({ ...base, PAYMENT_ENABLED_PROVIDERS: "shurjopay" })).toContain(
            "ShurjoPay is enabled but SP_ENDPOINT, SP_USERNAME, SP_PASSWORD, SP_PREFIX and SP_RETURN_URL are not configured",
        );
        expect(messages({ ...base, PAYMENT_DEFAULT_PROVIDER: "shurjopay" })).toContain(
            "PAYMENT_DEFAULT_PROVIDER shurjopay requires the SP_* sandbox configuration",
        );
    });

    it("rejects a default provider that is not in the explicit enabled list", () => {
        expect(
            messages({
                ...sandbox,
                PAYMENT_ENABLED_PROVIDERS: "",
                PAYMENT_DEFAULT_PROVIDER: "shurjopay",
            }),
        ).toEqual([]);
        expect(
            messages({
                ...sandbox,
                PAYMENT_ENABLED_PROVIDERS: "shurjopay",
                PAYMENT_DEFAULT_PROVIDER: "shurjopay",
            }),
        ).toEqual([]);
        expect(
            messages({
                ...base,
                PAYMENT_ENABLED_PROVIDERS: "shurjopay",
                PAYMENT_DEFAULT_PROVIDER: "shurjopay",
            }),
        ).not.toEqual([]);
    });
});

describe("envSchema live payment activation (D-M14-01, conditional)", () => {
    const messages = (input: object) => {
        const result = envSchema.safeParse(input);
        return result.success ? [] : result.error.issues.map((issue) => issue.message);
    };
    const full = {
        ...base,
        PAYMENT_LIVE_ACTIVATION: "enabled",
        PAYMENT_LIVE_PROVIDER: "shurjopay",
        PAYMENT_LIVE_PARTNER_CONTRACT_REF: "contract-2026-001",
        PAYMENT_LIVE_LEGAL_CLEARANCE_REF: "legal-memo-2026-01",
        PAYMENT_LIVE_KYC_DELEGATION: "confirmed",
        PAYMENT_LIVE_FEES_APPROVED_REF: "accountant-fees-2026",
        PAYMENT_LIVE_INVOICE_CONFIG_APPROVED_REF: "accountant-invoice-2026",
    };

    it("leaves every live activation variable unset by default", () => {
        const parsed = envSchema.parse(base);
        expect(parsed.PAYMENT_LIVE_ACTIVATION).toBeUndefined();
        expect(parsed.PAYMENT_LIVE_PROVIDER).toBeUndefined();
        expect(parsed.PAYMENT_LIVE_PARTNER_CONTRACT_REF).toBeUndefined();
    });

    it("refuses activation while any prerequisite reference is missing", () => {
        const partial: Record<string, string> = { ...full };
        delete partial.PAYMENT_LIVE_LEGAL_CLEARANCE_REF;
        expect(messages(partial).join(" ")).toContain(
            "PAYMENT_LIVE_ACTIVATION=enabled requires every prerequisite reference first",
        );
        expect(messages(partial).join(" ")).toContain("PAYMENT_LIVE_LEGAL_CLEARANCE_REF");
    });

    it("accepts a fully attested activation and never needs a credential to be set", () => {
        expect(messages(full)).toEqual([]);
    });

    it("rejects a provider id that is not a valid provider id", () => {
        expect(
            messages({ ...base, PAYMENT_LIVE_PROVIDER: "Not A Provider Id!" }).join(" "),
        ).toContain("PAYMENT_LIVE_PROVIDER must be a provider id");
    });
});
