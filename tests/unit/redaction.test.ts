import { describe, expect, it, vi } from "vitest";
import { logger } from "@utils/logger.js";
import { REDACTED, isSensitiveKey, redact } from "@utils/redaction.js";

/**
 * M2-T10 redaction regression suite.
 *
 * These cases are the ones pino's path-based `redact` cannot cover: arbitrary
 * nesting, arrays, credential-bearing Error objects and class instances. All
 * assertions are on the *redacted copy*; the source object must be untouched
 * (log redaction must never mutate application data).
 */
describe("deep log redaction (M2-T10)", () => {
    it("redacts credential-shaped keys at any nesting depth", () => {
        const source = {
            meta: {
                request: {
                    body: {
                        user: {
                            email: "person@example.test",
                            password: "S3cret-Passw0rd",
                            passwordHash: "$argon2id$v=19$m=65536,t=3,p=1$abc$def",
                        },
                    },
                },
                headers: {
                    Authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
                    Cookie: "sw_session=abc123; other=1",
                    "x-staff-bff-key": "staff-bff-secret-value",
                    "X-Api-Key": "api-key-value",
                },
            },
            otp: "123456",
            verificationCode: "654321",
            nested: { deeper: { resetToken: "reset-token-value" } },
            recoveryCodes: ["11111111", "22222222"],
            clientSecret: "provider-client-secret",
        };

        const redacted = redact(source);
        const text = JSON.stringify(redacted);

        for (const secret of [
            "S3cret-Passw0rd",
            "$argon2id$v=19",
            "eyJhbGciOiJIUzI1NiJ9",
            "sw_session=abc123",
            "staff-bff-secret-value",
            "api-key-value",
            "123456",
            "654321",
            "reset-token-value",
            "11111111",
            "provider-client-secret",
        ]) {
            expect(text).not.toContain(secret);
        }
        expect(text).toContain(REDACTED);
        // Non-sensitive operational context survives.
        expect(text).toContain("person@example.test");
    });

    it("does not mutate the object being logged", () => {
        const body = { password: "keep-me", email: "a@b.test" };
        const source = { req: { body } };

        redact(source);

        expect(body.password).toBe("keep-me");
        expect(source.req.body).toBe(body);
    });

    it("redacts credentials carried on Error objects and their properties", () => {
        const error = Object.assign(new Error("provider rejected request"), {
            code: "EPROVIDER",
            config: {
                headers: {
                    authorization: "Bearer leaked-provider-token",
                    "x-api-key": "leaked-api-key",
                },
            },
            request: { password: "leaked-password" },
        });
        const cause = Object.assign(new Error("root cause"), { token: "leaked-cause-token" });

        const redacted = redact({ err: error, cause, reason: "delivery_failed" }) as unknown as {
            err: Record<string, unknown>;
            cause: Record<string, unknown>;
            reason: string;
        };

        const text = JSON.stringify(redacted);
        expect(text).not.toContain("leaked-provider-token");
        expect(text).not.toContain("leaked-api-key");
        expect(text).not.toContain("leaked-password");
        expect(text).not.toContain("leaked-cause-token");

        // Useful operational detail is preserved for diagnosis.
        expect(redacted.err["name"]).toBe("Error");
        expect(redacted.err["message"]).toBe("provider rejected request");
        expect(String(redacted.err["stack"])).toContain("redaction.test");
        expect(redacted.err["code"]).toBe("EPROVIDER");
        expect(redacted.reason).toBe("delivery_failed");
    });

    it("handles arrays, cycles, Maps, binary payloads and very deep nesting", () => {
        const cyclic: Record<string, unknown> = { password: "cyclic-secret", items: [] };
        cyclic["self"] = cyclic;

        const binary = Buffer.from("file-content-that-must-not-be-logged");

        const deep = { a: { b: { c: { d: { e: { f: { g: { password: "too-deep" } } } } } } } };

        const redacted = redact({
            users: [{ email: "x@y.test", password: "array-secret" }],
            cyclic,
            map: new Map([["refreshToken", "map-secret"]]),
            set: new Set(["plain"]),
            binary,
            deep,
        });

        const text = JSON.stringify(redacted);
        expect(text).not.toContain("cyclic-secret");
        expect(text).not.toContain("array-secret");
        expect(text).not.toContain("map-secret");
        expect(text).not.toContain("file-content-that-must-not-be-logged");
        expect(text).not.toContain("too-deep");
        expect(text).toContain("[Circular]");
        expect(text).toContain("x@y.test");
    });

    it("classifies keys without over-redacting operational fields", () => {
        for (const sensitive of [
            "password",
            "Password",
            "new_password",
            "passwordHash",
            "refreshToken",
            "X-User-Bff-Key",
            "authorization",
            "otp",
            "verificationCode",
            "clientSecret",
            "secretKey",
            "apiSecretValue",
            "refreshTokenHash",
            "privateKey",
        ]) {
            expect(isSensitiveKey(sensitive), sensitive).toBe(true);
        }

        for (const safe of [
            "email",
            "userId",
            "job",
            "route",
            "code",
            "statusCode",
            "requestId",
            "reason",
            "audience",
            "attempt",
        ]) {
            expect(isSensitiveKey(safe), safe).toBe(false);
        }
    });

    it("applies deep redaction through the application logger wrapper", () => {
        const emit = vi.spyOn(logger.raw, "info").mockImplementation(() => undefined);

        try {
            logger.info(
                {
                    nested: { deeper: { session: { refreshToken: "wrapper-secret" } } },
                    message: "ok",
                },
                "wrapper redaction probe",
            );

            const [[bindings, message]] = emit.mock.calls as unknown as [
                [Record<string, unknown>, string],
            ];
            expect(JSON.stringify(bindings)).not.toContain("wrapper-secret");
            expect(message).toBe("wrapper redaction probe");
            // The wrapper passes a copy, not the caller's object.
            expect(JSON.stringify(bindings)).toContain(REDACTED);
        } finally {
            emit.mockRestore();
        }
    });
});
