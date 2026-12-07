import { describe, expect, it } from "vitest";
import { envSchema } from "@config/env/schema.js";

const base = { MONGODB_URI: "mongodb://127.0.0.1:27017/scopewise_test" };

const cloudinary = {
    CLOUDINARY_CLOUD_NAME: "test-cloud",
    CLOUDINARY_API_KEY: "test-key",
    CLOUDINARY_API_SECRET: "test-secret",
};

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
