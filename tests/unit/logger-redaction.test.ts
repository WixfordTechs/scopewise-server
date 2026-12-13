import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { redactPaths } from "@utils/logger.js";

/**
 * The production `Logger` wrapper builds pino with the exported
 * `redactPaths` and censor `[REDACTED]`. Testing that exact config through
 * a capture destination verifies the real redaction behaviour without
 * swapping the wrapper's transport.
 */
const capture = (): { lines: string[]; log: pino.Logger } => {
    const lines: string[] = [];
    const stream = new Writable({
        write(chunk, _encoding, callback) {
            lines.push(chunk.toString());
            callback();
        },
    });
    const log = pino(
        { level: "debug", redact: { paths: [...redactPaths], censor: "[REDACTED]" } },
        stream,
    );
    return { lines, log };
};

describe("structured log redaction (M2-T10)", () => {
    it("redacts BFF secrets, forwarded client details and token-ish fields", () => {
        const { lines, log } = capture();

        log.info(
            {
                req: {
                    headers: {
                        authorization: "Bearer super-secret-token",
                        cookie: "session=abc123",
                        "x-staff-bff-key": "staff-bff-secret-value",
                        "x-user-bff-key": "user-bff-secret-value",
                        "x-staff-client-ip": "203.0.113.7",
                        "x-user-client-ip": "203.0.113.8",
                    },
                },
                password: "Admin@123456",
                token: "raw-token",
                nested: { challengeToken: "ct-123", recoveryCodes: ["111111"] },
            },
            "redaction probe",
        );

        const out = lines.join("\n");
        expect(out).not.toContain("super-secret-token");
        expect(out).not.toContain("session=abc123");
        expect(out).not.toContain("staff-bff-secret-value");
        expect(out).not.toContain("user-bff-secret-value");
        expect(out).not.toContain("203.0.113.7");
        expect(out).not.toContain("203.0.113.8");
        expect(out).not.toContain("Admin@123456");
        expect(out).not.toContain("raw-token");
        expect(out).not.toContain("ct-123");
        expect(out).not.toContain("111111");
        expect(out).toContain("[REDACTED]");
    });

    it("keeps ordinary structured fields and the message", () => {
        const { lines, log } = capture();

        log.info(
            { job: "media-cleanup", attempt: 2, requestId: "req-1" },
            "job attempt failed; retrying",
        );

        const out = lines.join("\n");
        expect(out).toContain("media-cleanup");
        expect(out).toContain("req-1");
        expect(out).toContain("job attempt failed; retrying");
    });

    it("serializes errors with stack for server-side diagnosis", () => {
        const { lines, log } = capture();

        log.error({ err: new Error("boom") }, "Unhandled request error");

        const out = lines.join("\n");
        expect(out).toContain("boom");
        expect(out).toContain("stack");
    });
});
