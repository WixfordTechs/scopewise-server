import nodemailer, {
    type SendMailOptions,
    type SentMessageInfo,
    type Transporter,
} from "nodemailer";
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
     * **accepted** the submission for at least one recipient (SMTP 250),
     * nothing more. It does not mean the mailbox received it — later
     * hard/soft bounces are provider-side events this abstraction cannot see
     * without webhook/DSN support (that provider decision stays OPEN).
     * Callers must not treat acceptance as delivery.
     *
     * A *per-recipient rejection* (nodemailer resolves with an empty
     * `accepted` list and a populated `rejected` list, e.g. SMTP 550) is a
     * failure, not a success: it throws so the outbox retries instead of
     * marking the event delivered when nothing was queued.
     *
     * Records never contain the recipient address, message body, one-time
     * codes or SMTP settings — only the provider message id and counts.
     *
     * @param message - nodemailer message; `from` defaults to `EMAIL_FROM`,
     *                  then the authenticated mailbox.
     * @throws {ServiceUnavailableError} with a distinct message for an
     *         unconfigured transport, a submission failure and a provider
     *         rejection. The original error is attached as `cause` and logged
     *         with sensitive fields redacted.
     */
    public async send(message: SendMailOptions): Promise<MailSubmission> {
        if (!this.isConfigured()) {
            throw new ServiceUnavailableError("Email submission is not configured");
        }

        const from = message.from ?? env.EMAIL_FROM ?? env.SMTP_USERNAME;

        let info: SentMessageInfo;
        try {
            info = await this.transporter().sendMail({ ...message, from });
        } catch (err) {
            // No recipient address in the record: a mailbox is personal data
            // and the message may carry a one-time code or reset token.
            logger.error({ err }, "email submission failed");
            throw new ServiceUnavailableError("Email submission failed", { cause: err });
        }

        const acceptedCount = info.accepted?.length ?? 0;
        const rejectedCount = info.rejected?.length ?? 0;

        if (acceptedCount === 0 && rejectedCount > 0) {
            logger.warn(
                { rejectedCount, messageId: info.messageId },
                "email submission rejected by provider",
            );
            throw new ServiceUnavailableError("Email submission rejected by provider");
        }

        logger.info(
            { messageId: info.messageId, acceptedCount, rejectedCount },
            "email submission accepted",
        );
        return { accepted: true, messageId: info.messageId, response: info.response ?? "" };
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
