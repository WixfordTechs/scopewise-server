import { Types } from "mongoose";
import { env } from "@config/env.js";
import { logger } from "@utils/logger.js";
import { mailer, type Mailer } from "@utils/mailer.js";
import type { OutboxDoc } from "@shared/outbox/outbox.model.js";
import { outboxHandlers } from "@shared/outbox/outbox.service.js";
import { mail_event_types } from "@modules/notifications/mail-event-types.js";
import { seal, unseal } from "@shared/security/secret-box.js";
import { hashToken } from "@shared/security/token.service.js";
import {
    export_link_ttl_ms,
    password_reset_ttl_ms,
    verification_code_ttl_ms,
} from "@modules/user-auth/constants/user-auth.constants.js";
import {
    invite_token_ttl_ms,
    password_reset_token_ttl_ms,
    role_labels,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import { withTransaction } from "@shared/database/transaction.js";
import { moneyService } from "@modules/money/services/money.service.js";
import {
    userNotificationService,
    vettingNotice,
} from "@modules/notifications/services/user-notification.service.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserTokenModel } from "@modules/user-auth/models/user-token.model.js";
import { UserVerificationCodeModel } from "@modules/user-auth/models/user-verification-code.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import {
    renderAccountErasedEmail,
    renderAlreadyRegisteredEmail,
    renderDataExportEmail,
    renderDeletionScheduledEmail,
    renderGoogleActivatedEmail,
    renderPasswordResetEmail,
    renderVerificationCodeEmail,
} from "@modules/user-auth/services/user-email.templates.js";
import {
    renderInviteEmail,
    renderPasswordResetEmail as renderStaffPasswordResetEmail,
} from "@modules/staff-auth/services/staff-email.templates.js";

/**
 * Approved transactional-email handlers (M2-T07/T08).
 *
 * ONLY already-approved account-lifecycle emails are registered here
 * (customer identity UA-01..UA-25 incl. UA-06 OTP, UA-07 reset, UA-10
 * already-registered, UA-13a Google takeover, UA-14 Google-without-
 * password reset, DS-03/DS-08 deletion/export; staff invite/reset under
 * the SA-approved staff-auth implementation). No new trigger, channel,
 * audience or content is invented.
 *
 * Payload rule: ids + dedupe keys only, plus — where the email itself
 * carries a secret (verification code, reset/invite/export token) — that
 * secret AES-256-GCM-sealed with the existing secret-box. Plaintext
 * secrets never touch MongoDB payloads, logs or metrics. At delivery the
 * handler re-reads the hashed token/code row, re-verifies the hash and
 * expiry, unseals, renders the SAME template, and submits via Mailer.
 * A failed submission throws; the outbox worker owns retry/backoff/
 * dead-letter (no second retry loop in Mailer). `accepted` means SMTP
 * 250 submission only — never mailbox delivery or bounce proof.
 *
 * Deliberately NOT registered (need X-NOT-01 / channel policy):
 * marketing/product updates, WhatsApp/SMS, push, customer in-app,
 * staff in-app triggers, staff account-erased email (no prior trigger),
 * and any preference-gated notice. Push handlers stay disabled.
 */
export { mail_event_types, type MailEventType } from "@modules/notifications/mail-event-types.js";

/** Injected mail boundary for tests; production is the pooled Mailer. */
export interface MailHandlerDeps {
    readonly mailer: Pick<Mailer, "isConfigured" | "send">;
    readonly webAppUrl: string;
    readonly adminAppUrl: string;
    /** Sealing key for payload secrets; production requires STAFF_2FA_ENCRYPTION_KEY. */
    readonly sealingKey: string;
}

const dev_sealing_key = "dev-only-outbox-mail-sealing-key-0000000000";

export const defaultMailHandlerDeps = (): MailHandlerDeps => ({
    mailer,
    webAppUrl: env.WEB_APP_URL,
    adminAppUrl: env.ADMIN_APP_URL,
    sealingKey: env.STAFF_2FA_ENCRYPTION_KEY ?? dev_sealing_key,
});

/** Seals a payload secret for storage in an outbox row (never plaintext). */
export const sealMailSecret = (plaintext: string, sealingKey: string): string =>
    seal(plaintext, sealingKey);

const asObjectId = (value: unknown): Types.ObjectId | null =>
    typeof value === "string" && Types.ObjectId.isValid(value) ? new Types.ObjectId(value) : null;

const asString = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;

const findUser = async (id: Types.ObjectId | null) => (id ? UserModel.findById(id).exec() : null);

const findStaff = async (id: Types.ObjectId | null) => (id ? StaffModel.findById(id).exec() : null);

const expiredError = (kind: string): Error =>
    new Error(`mail event expired before delivery: ${kind}`);

const unsealSecret = (sealed: string | null, sealingKey: string): string | null => {
    if (!sealed) return null;
    try {
        return unseal(sealed, sealingKey);
    } catch {
        return null;
    }
};

/**
 * Builds the eight handlers against an injected mailer. Handlers throw on
 * unusable/expired/missing token rows (worker retries, then dead-letters)
 * and on SMTP submission failure. They never log codes/tokens/links.
 */
export const makeMailHandlers = (deps: MailHandlerDeps = defaultMailHandlerDeps()) => {
    const submit = async (
        doc: OutboxDoc,
        to: string,
        subject: string,
        html: string,
        text: string,
    ): Promise<void> => {
        if (!deps.mailer.isConfigured()) {
            throw new Error(`smtp not configured; cannot submit ${doc.type}`);
        }
        const submission = await deps.mailer.send({ to, subject, html, text });
        if (!submission.accepted) throw new Error(`smtp submission not accepted: ${doc.type}`);
        logger.info(
            { eventId: doc.eventId, type: doc.type, messageId: submission.messageId },
            "outbox mail submission accepted",
        );
    };

    const userVerificationCode = async (doc: OutboxDoc): Promise<void> => {
        const userId = asObjectId(doc.payload.userId);
        const code = unsealSecret(asString(doc.payload.sealedCode), deps.sealingKey);
        const user = await findUser(userId);
        if (user?.status !== "pending" || !code) {
            throw expiredError(mail_event_types.userVerificationCode);
        }
        const row = await UserVerificationCodeModel.findById(userId).exec();
        if (!row || row.codeExpiresAt.getTime() <= Date.now()) {
            throw expiredError(mail_event_types.userVerificationCode);
        }
        if (row.codeHash !== hashToken(`${userId!.toString()}:${code}`)) {
            throw expiredError(mail_event_types.userVerificationCode);
        }
        const email = renderVerificationCodeEmail({
            name: user.name,
            code,
            expiresInMinutes: verification_code_ttl_ms / 60_000,
        });
        await submit(doc, user.email, email.subject, email.html, email.text);
    };

    const userAlreadyRegistered = async (doc: OutboxDoc): Promise<void> => {
        const userId = asObjectId(doc.payload.userId);
        const user = await findUser(userId);
        if (!user || user.status === "pending" || user.status === "deleted") {
            throw expiredError(mail_event_types.userAlreadyRegistered);
        }
        const email = renderAlreadyRegisteredEmail({ name: user.name });
        await submit(doc, user.email, email.subject, email.html, email.text);
    };

    const userGoogleActivated = async (doc: OutboxDoc): Promise<void> => {
        const userId = asObjectId(doc.payload.userId);
        const user = await findUser(userId);
        if (user?.status !== "active") {
            throw expiredError(mail_event_types.userGoogleActivated);
        }
        const email = renderGoogleActivatedEmail({ name: user.name });
        await submit(doc, user.email, email.subject, email.html, email.text);
    };

    const userPasswordReset = async (doc: OutboxDoc): Promise<void> => {
        const userId = asObjectId(doc.payload.userId);
        const token = unsealSecret(asString(doc.payload.sealedToken), deps.sealingKey);
        const user = await findUser(userId);
        if (user?.status !== "active" || !token) {
            throw expiredError(mail_event_types.userPasswordReset);
        }
        const row = await UserTokenModel.findOne({
            userId: user._id,
            purpose: "password_reset",
            tokenHash: hashToken(token),
            usedAt: { $exists: false },
        }).exec();
        if (!row || row.expiresAt.getTime() <= Date.now()) {
            throw expiredError(mail_event_types.userPasswordReset);
        }
        const url = new URL("/reset-password", deps.webAppUrl);
        url.searchParams.set("token", token);
        const email = renderPasswordResetEmail({
            name: user.name,
            link: url.toString(),
            expiresInMinutes: password_reset_ttl_ms / 60_000,
        });
        await submit(doc, user.email, email.subject, email.html, email.text);
    };

    const userDataExport = async (doc: OutboxDoc): Promise<void> => {
        const userId = asObjectId(doc.payload.userId);
        const token = unsealSecret(asString(doc.payload.sealedToken), deps.sealingKey);
        const user = await findUser(userId);
        if (user?.status !== "active" || !token) {
            throw expiredError(mail_event_types.userDataExport);
        }
        const row = await UserTokenModel.findOne({
            userId: user._id,
            purpose: "data_export",
            tokenHash: hashToken(token),
            usedAt: { $exists: false },
        }).exec();
        if (!row || row.expiresAt.getTime() <= Date.now()) {
            throw expiredError(mail_event_types.userDataExport);
        }
        const url = new URL("/account/export", deps.webAppUrl);
        url.searchParams.set("token", token);
        const email = renderDataExportEmail({
            name: user.name,
            link: url.toString(),
            expiresInHours: export_link_ttl_ms / 3_600_000,
        });
        await submit(doc, user.email, email.subject, email.html, email.text);
    };

    const userDeletionScheduled = async (doc: OutboxDoc): Promise<void> => {
        const userId = asObjectId(doc.payload.userId);
        const scheduledForRaw = asString(doc.payload.scheduledFor);
        const user = await findUser(userId);
        if (user?.status !== "active" || !scheduledForRaw) {
            throw expiredError(mail_event_types.userDeletionScheduled);
        }
        const scheduledFor = user.deletionScheduledAt ?? new Date(scheduledForRaw);
        const email = renderDeletionScheduledEmail({
            name: user.name,
            date: scheduledFor.toISOString().slice(0, 10),
        });
        await submit(doc, user.email, email.subject, email.html, email.text);
    };

    /** In-app only (X-NOT-01): writes the agency's bell row once per event; sends no email. */
    const verificationDecided = async (doc: OutboxDoc): Promise<void> => {
        const payload = doc.payload as { agencyUserId?: string; decision?: string; tier?: string };
        if (!payload.agencyUserId || !payload.decision) {
            throw expiredError(mail_event_types.verificationDecided);
        }
        const notice = vettingNotice(payload.decision, payload.tier);
        await userNotificationService.createOnce({
            userId: payload.agencyUserId,
            kind: "verification.decided",
            ...notice,
            href: "/workspace",
            sourceEventId: doc.eventId,
        });
    };

    /** In-app only (P6 M-07): one bell row per event, fixed display text, never the staff reason. */
    const marketplaceNotice = async (doc: OutboxDoc): Promise<void> => {
        const p = doc.payload as Record<string, string | undefined>;
        if (!p.userId || !p.kind || !p.title || !p.href) {
            throw expiredError(mail_event_types.marketplaceNotice);
        }
        await userNotificationService.createOnce({
            userId: p.userId,
            kind: p.kind,
            title: p.title,
            subtitle: p.subtitle ?? "",
            href: p.href,
            sourceEventId: doc.eventId,
        });
    };

    /** X-FIN-03: settles the fund the dispute decision names. A repeat finds it settled and does nothing. */
    const disputeDecided = async (doc: OutboxDoc): Promise<void> => {
        const p = doc.payload as {
            disputeId?: string;
            fundId?: string | null;
            kind?: "release" | "refund" | "split";
            agencyPercent?: number;
        };
        if (!p.disputeId || !p.kind) throw expiredError(mail_event_types.disputeDecided);
        await withTransaction((session) =>
            moneyService.applyDispute(
                {
                    disputeId: p.disputeId!,
                    fundId: p.fundId ?? null,
                    kind: p.kind as "release",
                    agencyPercent: p.agencyPercent ?? 0,
                },
                session,
            ),
        );
    };

    const userAccountErased = async (doc: OutboxDoc): Promise<void> => {
        const to = asString(doc.payload.to);
        const name = asString(doc.payload.name);
        if (!to || !name) throw expiredError(mail_event_types.userAccountErased);
        const email = renderAccountErasedEmail({ name });
        await submit(doc, to, email.subject, email.html, email.text);
    };

    const staffInvite = async (doc: OutboxDoc): Promise<void> => {
        const staffId = asObjectId(doc.payload.staffId);
        const token = unsealSecret(asString(doc.payload.sealedToken), deps.sealingKey);
        const invitedBy = asString(doc.payload.invitedBy);
        const staff = await findStaff(staffId);
        if (staff?.status !== "invited" || !token) {
            throw expiredError(mail_event_types.staffInvite);
        }
        const row = await StaffTokenModel.findOne({
            staffId: staff._id,
            purpose: "invite",
            tokenHash: hashToken(token),
            usedAt: { $exists: false },
        }).exec();
        if (!row || row.expiresAt.getTime() <= Date.now()) {
            throw expiredError(mail_event_types.staffInvite);
        }
        const url = new URL("/accept-invite", deps.adminAppUrl);
        url.searchParams.set("token", token);
        const email = renderInviteEmail({
            roleLabel: role_labels[staff.role],
            link: url.toString(),
            expiresInHours: invite_token_ttl_ms / 3_600_000,
            ...(invitedBy ? { invitedBy } : {}),
        });
        await submit(doc, staff.email, email.subject, email.html, email.text);
    };

    const staffPasswordReset = async (doc: OutboxDoc): Promise<void> => {
        const staffId = asObjectId(doc.payload.staffId);
        const token = unsealSecret(asString(doc.payload.sealedToken), deps.sealingKey);
        const staff = await findStaff(staffId);
        if (staff?.status !== "active" || !token) {
            throw expiredError(mail_event_types.staffPasswordReset);
        }
        const row = await StaffTokenModel.findOne({
            staffId: staff._id,
            purpose: "password_reset",
            tokenHash: hashToken(token),
            usedAt: { $exists: false },
        }).exec();
        if (!row || row.expiresAt.getTime() <= Date.now()) {
            throw expiredError(mail_event_types.staffPasswordReset);
        }
        const url = new URL("/reset-password", deps.adminAppUrl);
        url.searchParams.set("token", token);
        const email = renderStaffPasswordResetEmail({
            link: url.toString(),
            expiresInMinutes: password_reset_token_ttl_ms / 60_000,
        });
        await submit(doc, staff.email, email.subject, email.html, email.text);
    };

    return {
        userVerificationCode,
        userAlreadyRegistered,
        userGoogleActivated,
        userPasswordReset,
        userDataExport,
        userDeletionScheduled,
        userAccountErased,
        verificationDecided,
        marketplaceNotice,
        disputeDecided,
        staffInvite,
        staffPasswordReset,
    };
};

let registered = false;

/**
 * Registers the approved mail handlers on the production registry.
 * Idempotent per process (second call is a no-op) so boot wiring and
 * tests cannot double-register. Call once from `server.ts` before the
 * scheduler starts.
 */
export const registerMailHandlers = (deps: MailHandlerDeps = defaultMailHandlerDeps()): void => {
    if (registered) return;
    registered = true;
    const handlers = makeMailHandlers(deps);
    outboxHandlers.register(mail_event_types.userVerificationCode, handlers.userVerificationCode);
    outboxHandlers.register(mail_event_types.userAlreadyRegistered, handlers.userAlreadyRegistered);
    outboxHandlers.register(mail_event_types.userGoogleActivated, handlers.userGoogleActivated);
    outboxHandlers.register(mail_event_types.userPasswordReset, handlers.userPasswordReset);
    outboxHandlers.register(mail_event_types.userDataExport, handlers.userDataExport);
    outboxHandlers.register(mail_event_types.userDeletionScheduled, handlers.userDeletionScheduled);
    outboxHandlers.register(mail_event_types.userAccountErased, handlers.userAccountErased);
    outboxHandlers.register(mail_event_types.verificationDecided, handlers.verificationDecided);
    outboxHandlers.register(mail_event_types.marketplaceNotice, handlers.marketplaceNotice);
    outboxHandlers.register(mail_event_types.disputeDecided, handlers.disputeDecided);
    outboxHandlers.register(mail_event_types.staffInvite, handlers.staffInvite);
    outboxHandlers.register(mail_event_types.staffPasswordReset, handlers.staffPasswordReset);
};
