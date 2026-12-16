/**
 * Registered lifecycle-mail event types.
 *
 * Lives in its own module (re-exported from `mail-handlers.ts`) so read-only
 * tooling such as `scripts/outbox-status.ts` can report "unhandled" backlog
 * against the same list the worker registers, without importing the handler
 * module (which pulls in mongoose models, the mailer and env-bound deps).
 *
 * Every value here is registered by `registerMailHandlers()` in `server.ts`.
 * Adding an event type means adding it here and registering a handler; a unit
 * test asserts the two stay identical.
 */
export const mail_event_types = {
    userVerificationCode: "user.verification_code.requested",
    userAlreadyRegistered: "user.already_registered_notice",
    userGoogleActivated: "user.google_activated",
    userPasswordReset: "user.password_reset.requested",
    userDataExport: "user.data_export.requested",
    userDeletionScheduled: "user.deletion_scheduled",
    userAccountErased: "user.account_erased_notice",
    staffInvite: "staff.invite.requested",
    staffPasswordReset: "staff.password_reset.requested",
    /** Not an email: the in-app notice for an agency vetting decision (X-NOT-01, M8-T07). Shares the registry so the status tooling counts it. */
    verificationDecided: "verification.decided",
    /** In-app notice from a marketplace staff action (P6 M-07). No email. */
    marketplaceNotice: "marketplace.notice",
    /** The P7 dispute decision, consumed by the money service (X-FIN-03). Not an email. */
    disputeDecided: "dispute.decided",
} as const;

export type MailEventType = (typeof mail_event_types)[keyof typeof mail_event_types];

/** All registered event types as plain strings, in declaration order. */
export const registered_mail_event_types: readonly string[] = Object.values(mail_event_types);
