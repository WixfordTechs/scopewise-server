import { OutboxHandlers, outboxHandlers } from "@shared/outbox/outbox.service.js";
import { makeOutboxJob } from "@shared/outbox/outbox.worker.js";
import {
    defaultMailHandlerDeps,
    makeMailHandlers,
    mail_event_types,
} from "@modules/notifications/mail-handlers.js";

/**
 * Test seam for DB suites that fake `@utils/mailer`: transactional mail
 * now lands in the outbox, so suites drive one worker tick (against a
 * fresh handler registry bound to the mocked mailer) to deliver it into
 * their `mail.sent` fake — same observable behavior as the old direct
 * send, without weakening any assertion.
 */
let cachedHandlers: OutboxHandlers | null = null;

export const testMailHandlers = (): OutboxHandlers => {
    cachedHandlers ??= (() => {
        const registry = new OutboxHandlers();
        const handlers = makeMailHandlers(defaultMailHandlerDeps());
        registry.register(mail_event_types.userVerificationCode, handlers.userVerificationCode);
        registry.register(mail_event_types.userAlreadyRegistered, handlers.userAlreadyRegistered);
        registry.register(mail_event_types.userGoogleActivated, handlers.userGoogleActivated);
        registry.register(mail_event_types.userPasswordReset, handlers.userPasswordReset);
        registry.register(mail_event_types.userDataExport, handlers.userDataExport);
        registry.register(mail_event_types.userDeletionScheduled, handlers.userDeletionScheduled);
        registry.register(mail_event_types.userAccountErased, handlers.userAccountErased);
        registry.register(mail_event_types.verificationDecided, handlers.verificationDecided);
        registry.register(mail_event_types.marketplaceNotice, handlers.marketplaceNotice);
        registry.register(mail_event_types.disputeDecided, handlers.disputeDecided);
        registry.register(mail_event_types.staffInvite, handlers.staffInvite);
        registry.register(mail_event_types.staffPasswordReset, handlers.staffPasswordReset);
        return registry;
    })();
    return cachedHandlers;
};

/** Runs one outbox tick with the test mail handlers (delivers pending mail). */
export const driveOutbox = async (): Promise<void> => {
    const job = makeOutboxJob(1_000, testMailHandlers());
    await job.run({ signal: new AbortController().signal, attempt: 1 });
};

/**
 * Polls `driveOutbox` until `check` passes or the timeout expires. Replaces
 * `vi.waitFor(() => expect(mail.sent)...)` waits that assumed synchronous
 * direct sends.
 */
export const waitForOutboxMail = async (check: () => boolean, timeoutMs = 5_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        await driveOutbox();
        if (check()) return;
        if (Date.now() >= deadline) throw new Error("timed out waiting for outbox mail");
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
};

/** Production registry (empty in tests until a suite registers explicitly). */
export { outboxHandlers };
