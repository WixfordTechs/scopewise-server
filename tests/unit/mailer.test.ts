import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
    const sendMail = vi.fn();
    const verify = vi.fn();
    const close = vi.fn();
    const createTransport = vi.fn(() => ({ sendMail, verify, close }));
    return { sendMail, verify, close, createTransport };
});

vi.mock("nodemailer", () => ({ default: { createTransport: mocks.createTransport } }));

const smtpEnv: Readonly<Record<string, string>> = {
    SMTP_HOST: "smtp.example.test",
    SMTP_PORT: "587",
    SMTP_SECURE: "false",
    SMTP_USERNAME: "mailer@example.test",
    SMTP_PASSWORD: "app-password",
    EMAIL_FROM: "Scopewise <mailer@example.test>",
};

/**
 * Loads a fresh module graph so `env` is parsed with the stubs in place.
 *
 * `vi.resetModules()` also gives the mailer a new `AppError` module instance,
 * so the error class is imported in the same graph rather than at file scope.
 */
const loadMailer = async () => {
    vi.resetModules();
    const [{ mailer }, errors, { logger }] = await Promise.all([
        import("@utils/mailer.js"),
        import("@shared/errors/app.error.js"),
        import("@utils/logger.js"),
    ]);
    return { mailer, errors, logger };
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendMail.mockResolvedValue({ messageId: "message-1" });
    mocks.verify.mockResolvedValue(true);
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("Mailer without SMTP configuration", () => {
    beforeEach(() => {
        for (const key of Object.keys(smtpEnv)) delete process.env[key];
    });

    it("reports itself as unconfigured", async () => {
        const { mailer } = await loadMailer();

        expect(mailer.isConfigured()).toBe(false);
    });

    it("returns false from verify without opening a connection", async () => {
        const { mailer } = await loadMailer();

        await expect(mailer.verify()).resolves.toBe(false);
        expect(mocks.createTransport).not.toHaveBeenCalled();
    });

    it("rejects send with a 503 service error", async () => {
        const { mailer, errors } = await loadMailer();

        await expect(
            mailer.send({ to: "user@example.test", subject: "Hello", text: "Hi" }),
        ).rejects.toBeInstanceOf(errors.ServiceUnavailableError);
        expect(mocks.sendMail).not.toHaveBeenCalled();
    });

    it("closes cleanly when no transport was ever created", async () => {
        const { mailer } = await loadMailer();

        await expect(mailer.close()).resolves.toBeUndefined();
    });
});

describe("Mailer with SMTP configuration", () => {
    beforeEach(() => {
        for (const [key, value] of Object.entries(smtpEnv)) vi.stubEnv(key, value);
    });

    it("builds the transport from the validated env", async () => {
        const { mailer } = await loadMailer();
        await mailer.verify();

        expect(mailer.isConfigured()).toBe(true);
        expect(mocks.createTransport).toHaveBeenCalledWith(
            expect.objectContaining({
                host: "smtp.example.test",
                port: 587,
                secure: false,
                requireTLS: true,
                auth: { user: "mailer@example.test", pass: "app-password" },
                pool: true,
            }),
        );
    });

    it("defaults the sender to EMAIL_FROM", async () => {
        const { mailer } = await loadMailer();

        await mailer.send({ to: "user@example.test", subject: "Hello", text: "Hi" });

        expect(mocks.sendMail).toHaveBeenCalledWith(
            expect.objectContaining({
                from: "Scopewise <mailer@example.test>",
                to: "user@example.test",
                subject: "Hello",
            }),
        );
    });

    it("reuses the pooled transport across sends", async () => {
        const { mailer } = await loadMailer();

        await mailer.send({ to: "a@example.test", subject: "One", text: "1" });
        await mailer.send({ to: "b@example.test", subject: "Two", text: "2" });

        expect(mocks.createTransport).toHaveBeenCalledTimes(1);
        expect(mocks.sendMail).toHaveBeenCalledTimes(2);
    });

    it("wraps delivery failures in a service error and logs them", async () => {
        const { mailer, errors } = await loadMailer();
        mocks.sendMail.mockRejectedValueOnce(new Error("smtp down"));

        await expect(
            mailer.send({ to: "user@example.test", subject: "Hello", text: "Hi" }),
        ).rejects.toMatchObject({
            code: errors.ErrorCode.SERVICE_UNAVAILABLE,
            message: "Email submission failed",
        });
    });

    it("closes the pooled transport", async () => {
        const { mailer } = await loadMailer();
        await mailer.send({ to: "user@example.test", subject: "Hello", text: "Hi" });

        await mailer.close();

        expect(mocks.close).toHaveBeenCalledTimes(1);
    });

    it("treats a fully rejected recipient list as a failure, not a delivery", async () => {
        // nodemailer RESOLVES when the server rejects every recipient
        // (e.g. SMTP 550 for a mailbox); the outbox must retry, not mark the
        // event delivered.
        const { mailer, errors, logger } = await loadMailer();
        const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
        mocks.sendMail.mockResolvedValueOnce({
            messageId: "rejected-1",
            response: "550 5.1.1 recipient address rejected",
            accepted: [],
            rejected: ["user@example.test"],
        });

        try {
            await expect(
                mailer.send({ to: "user@example.test", subject: "Hello", text: "Hi" }),
            ).rejects.toMatchObject({
                code: errors.ErrorCode.SERVICE_UNAVAILABLE,
                message: "Email submission rejected by provider",
            });

            const [bindings, message] =
                (warn.mock.calls as unknown as [Record<string, unknown>, string][])[0] ?? [];
            expect(message).toBe("email submission rejected by provider");
            expect(bindings).toEqual({ rejectedCount: 1, messageId: "rejected-1" });
            // Neither the recipient nor the server response text is logged.
            expect(JSON.stringify(bindings)).not.toContain("user@example.test");
            expect(JSON.stringify(bindings)).not.toContain("550");
        } finally {
            warn.mockRestore();
        }
    });

    it("keeps acceptance when at least one recipient was accepted", async () => {
        const { mailer } = await loadMailer();
        mocks.sendMail.mockResolvedValueOnce({
            messageId: "partial-1",
            accepted: ["good@example.test"],
            rejected: ["bad@example.test"],
        });

        const submission = await mailer.send({
            to: ["good@example.test", "bad@example.test"],
            subject: "Hello",
            text: "Hi",
        });

        expect(submission.accepted).toBe(true);
        expect(submission.messageId).toBe("partial-1");
    });

    it("never writes the recipient or message body into delivery logs", async () => {
        const { mailer, logger } = await loadMailer();
        const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
        const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);

        try {
            await mailer.send({
                to: "person@example.test",
                subject: "Your code",
                text: "OTP 998877",
            });
            mocks.sendMail.mockRejectedValueOnce(new Error("connection reset"));
            await mailer
                .send({
                    to: "person@example.test",
                    subject: "Your code",
                    text: "OTP 998877",
                })
                .catch(() => undefined);

            const accepted =
                (info.mock.calls as unknown as [Record<string, unknown>, string][]).find(
                    ([, message]) => message === "email submission accepted",
                ) ?? [];
            expect(accepted[0]).toEqual({
                messageId: "message-1",
                acceptedCount: 0,
                rejectedCount: 0,
            });

            const failed =
                (error.mock.calls as unknown as [Record<string, unknown>, string][])[0] ?? [];
            expect(failed[1]).toBe("email submission failed");
            expect(JSON.stringify(failed)).not.toContain("person@example.test");
            expect(JSON.stringify(failed)).not.toContain("998877");
        } finally {
            info.mockRestore();
            error.mockRestore();
        }
    });

    it("distinguishes a configured transport that cannot verify from an unconfigured one", async () => {
        const { mailer } = await loadMailer();
        mocks.verify.mockRejectedValueOnce(new Error("EAUTH invalid login"));

        await expect(mailer.verify()).rejects.toThrow("EAUTH");
        // The transport preference is unchanged: configured, just unhealthy.
        expect(mailer.isConfigured()).toBe(true);
    });

    it("closes twice safely and rebuilds the transport on the next send", async () => {
        const { mailer } = await loadMailer();
        await mailer.send({ to: "a@example.test", subject: "One", text: "1" });
        expect(mocks.createTransport).toHaveBeenCalledTimes(1);

        await mailer.close();
        await mailer.close();
        expect(mocks.close).toHaveBeenCalledTimes(1);

        await mailer.send({ to: "b@example.test", subject: "Two", text: "2" });
        expect(mocks.createTransport).toHaveBeenCalledTimes(2);
    });

    it("uses implicit TLS without STARTTLS on port 465", async () => {
        vi.stubEnv("SMTP_PORT", "465");
        vi.stubEnv("SMTP_SECURE", "true");
        const { mailer } = await loadMailer();

        await mailer.verify();

        expect(mocks.createTransport).toHaveBeenCalledWith(
            expect.objectContaining({ port: 465, secure: true, requireTLS: false }),
        );
    });
});
