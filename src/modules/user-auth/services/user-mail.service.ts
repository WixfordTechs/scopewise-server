import { env } from "@config/env.js";
import { logger } from "@utils/logger.js";
import { mailer } from "@utils/mailer.js";
import type { MailTransport } from "@modules/staff-auth/services/staff-mail.service.js";
import { verification_code_ttl_ms } from "@modules/user-auth/constants/user-auth.constants.js";
import {
    renderAlreadyRegisteredEmail,
    renderVerificationCodeEmail,
    type RenderedEmail,
} from "@modules/user-auth/services/user-email.templates.js";

/** Reports delivery as a boolean: callers never fail a request because email did. */
export class UserMailService {
    constructor(
        private readonly transport: MailTransport = mailer,
        private readonly logSecrets = !env.isProduction,
    ) {}

    public sendVerificationCode(params: {
        readonly to: string;
        readonly name: string;
        readonly code: string;
    }): Promise<boolean> {
        // Development only: sign-up addresses are often fake, so the log is the way in.
        if (this.logSecrets) {
            logger.info({ to: params.to, code: params.code }, "verification code (development)");
        }
        return this.deliver(
            params.to,
            "verification_code",
            renderVerificationCodeEmail({
                name: params.name,
                code: params.code,
                expiresInMinutes: verification_code_ttl_ms / 60_000,
            }),
        );
    }

    public sendAlreadyRegistered(params: {
        readonly to: string;
        readonly name: string;
    }): Promise<boolean> {
        return this.deliver(params.to, "already_registered", renderAlreadyRegisteredEmail(params));
    }

    private async deliver(to: string, kind: string, email: RenderedEmail): Promise<boolean> {
        if (!this.transport.isConfigured()) {
            logger.warn({ to, kind }, "smtp is not configured; customer email was not sent");
            return false;
        }
        try {
            await this.transport.send({
                to,
                subject: email.subject,
                html: email.html,
                text: email.text,
            });
            return true;
        } catch {
            return false;
        }
    }
}

export const userMailService = new UserMailService();
