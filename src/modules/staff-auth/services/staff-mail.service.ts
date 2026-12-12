import type { SendMailOptions } from "nodemailer";
import { env } from "@config/env.js";
import { mailer } from "@utils/mailer.js";
import { logger } from "@utils/logger.js";
import {
    invite_token_ttl_ms,
    password_reset_token_ttl_ms,
    role_labels,
    type StaffRole,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import {
    renderInviteEmail,
    renderPasswordResetEmail,
    type RenderedEmail,
} from "@modules/staff-auth/services/staff-email.templates.js";

export interface MailTransport {
    isConfigured(): boolean;
    send(message: SendMailOptions): Promise<unknown>;
}

export interface StaffMailConfig {
    readonly adminAppUrl: string;
    readonly logLinks: boolean;
}

export const buildAdminLink = (baseUrl: string, path: string, token: string): string => {
    const url = new URL(path, baseUrl);
    url.searchParams.set("token", token);
    return url.toString();
};

/** Reports delivery as a boolean: callers never fail a request because email did. */
export class StaffMailService {
    constructor(
        private readonly transport: MailTransport = mailer,
        private readonly config: StaffMailConfig = {
            adminAppUrl: env.ADMIN_APP_URL,
            logLinks: !env.isProduction,
        },
    ) {}

    public sendInvitation(params: {
        readonly to: string;
        readonly token: string;
        readonly role: StaffRole;
        readonly invitedBy?: string;
    }): Promise<boolean> {
        const link = buildAdminLink(this.config.adminAppUrl, "/accept-invite", params.token);
        return this.deliver(
            params.to,
            "invitation",
            link,
            renderInviteEmail({
                roleLabel: role_labels[params.role],
                link,
                expiresInHours: invite_token_ttl_ms / 3_600_000,
                ...(params.invitedBy && { invitedBy: params.invitedBy }),
            }),
        );
    }

    public sendPasswordReset(params: {
        readonly to: string;
        readonly token: string;
    }): Promise<boolean> {
        const link = buildAdminLink(this.config.adminAppUrl, "/reset-password", params.token);
        return this.deliver(
            params.to,
            "password_reset",
            link,
            renderPasswordResetEmail({
                link,
                expiresInMinutes: password_reset_token_ttl_ms / 60_000,
            }),
        );
    }

    private async deliver(
        to: string,
        kind: string,
        link: string,
        email: RenderedEmail,
    ): Promise<boolean> {
        // Development only: the seeded staff emails do not exist, so the link is the only way in.
        if (this.config.logLinks) logger.info({ to, kind, link }, "staff email link (development)");

        if (!this.transport.isConfigured()) {
            logger.warn({ to, kind }, "smtp is not configured; staff email was not sent");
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

export const staffMailService = new StaffMailService();
