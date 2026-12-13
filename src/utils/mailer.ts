import nodemailer, { type SendMailOptions, type Transporter } from "nodemailer";
import { env } from "@config/env.js";
import { ServiceUnavailableError } from "@shared/errors/app.error.js";
import { logger } from "@utils/logger.js";

/**
 * Result of a successful SMTP **submission**.
 *
 * `accepted: true` means the provider returned 250 — the message entered
 * its queue. Delivery to the mailbox is a later, provider-side event
 * (bounces arrive via provider webhooks/DSN, which this abstraction does
 * not consume yet). Never present acceptance as delivery.
 */
export interface MailSubmission {
    readonly accepted: true;
    readonly messageId: string;
    readonly response: string;
}

const connection_timeout = 10_000;
const greeting_timeout = 10_000;
const socket_timeout = 15_000;
const pool_max_connections = 3;
const pool_max_messages = 100;

/**
 * Outgoing email over SMTP.
 *
 * The transport is created once and pooled, because every new SMTP connection
 * costs a TLS handshake and an authentication round-trip. It stays optional:
 * when the SMTP trio is absent the app boots normally and `send` fails with
 * `503 SERVICE_UNAVAILABLE` instead of crashing the process.
 *
 * `EMAIL_FROM` is the default sender; without it the authenticated mailbox is
 * used, which is what Gmail requires anyway.
 */
export class Mailer {
    private transport: Transporter | null = null;

    /** True when a host and credentials are configured. */
    public isConfigured(): boolean {
        return Boolean(env.SMTP_HOST && env.SMTP_USERNAME && env.SMTP_PASSWORD);
    }

    /**
     * Opens a connection and authenticates without sending a message.
     *
     * Used at boot and by diagnostics; returns `false` when email is disabled
     * so a caller can distinguish "not configured" from "configured but down".
     */
    public async verify(): Promise<boolean> {
        if (!this.isConfigured()) return false;
        await this.transporter().verify();
        return true;
    }

    /**
     * Submits a single message to the SMTP provider.
     *
     * Semantics (do not over-claim): a resolved promise means the provider
     * **accepted** the submission (SMTP 250), nothing more. It does not mean
     * the mailbox received it — later hard/soft bounces are provider-side
     * events this abstraction cannot see without webhooks/DSN support.
     * Callers must not treat acceptance as delivery (see M2-T08).
     *
     * @param message - nodemailer message; `from` defaults to `EMAIL_FROM`,
     *                  then the authenticated mailbox.
     * @throws {ServiceUnavailableError} when SMTP is unconfigured or the
     *         submission fails. The original error is attached as `cause`
     *         and logged with its credentials redacted.
     */
    public async send(message: SendMailOptions): Promise<MailSubmission> {
        if (!this.isConfigured()) {
            throw new ServiceUnavailableError("Email submission is not configured");
        }

        const from = message.from ?? env.EMAIL_FROM ?? env.SMTP_USERNAME;
        try {
            const info = await this.transporter().sendMail({ ...message, from });
            logger.info({ to: message.to, messageId: info.messageId }, "email submission accepted");
            return { accepted: true, messageId: info.messageId, response: info.response ?? "" };
        } catch (err) {
            logger.error({ err, to: message.to }, "email submission failed");
            throw new ServiceUnavailableError("Email submission failed", { cause: err });
        }
    }

    /** Closes pooled sockets; a no-op when no message was ever sent. */
    public close(): Promise<void> {
        const transport = this.transport;
        this.transport = null;
        if (!transport) return Promise.resolve();
        transport.close();
        logger.info("smtp transport closed");
        return Promise.resolve();
    }

    /** A cached, pooled transport built from the validated env. */
    private transporter(): Transporter {
        if (this.transport) return this.transport;

        this.transport = nodemailer.createTransport({
            host: env.SMTP_HOST,
            port: env.SMTP_PORT,
            secure: env.SMTP_SECURE,
            // 587 upgrades via STARTTLS; never fall back to plaintext.
            requireTLS: !env.SMTP_SECURE,
            auth: {
                user: env.SMTP_USERNAME,
                pass: env.SMTP_PASSWORD,
            },
            pool: true,
            maxConnections: pool_max_connections,
            maxMessages: pool_max_messages,
            connectionTimeout: connection_timeout,
            greetingTimeout: greeting_timeout,
            socketTimeout: socket_timeout,
        });

        logger.info(
            {
                host: env.SMTP_HOST,
                port: env.SMTP_PORT,
                secure: env.SMTP_SECURE,
                poolMaxConnections: pool_max_connections,
            },
            "smtp transport created",
        );

        return this.transport;
    }
}

export const mailer = new Mailer();
