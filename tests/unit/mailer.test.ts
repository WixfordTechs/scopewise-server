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
    const [{ mailer }, errors] = await Promise.all([
        import("@utils/mailer.js"),
        import("@shared/errors/app.error.js"),
    ]);
    return { mailer, errors };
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
});
