import { describe, expect, it, vi } from "vitest";
import {
    mail_event_types,
    makeMailHandlers,
    registerMailHandlers,
    sealMailSecret,
    type MailHandlerDeps,
} from "@modules/notifications/mail-handlers.js";
import { OutboxHandlers, outboxHandlers } from "@shared/outbox/outbox.service.js";
import { unseal } from "@shared/security/secret-box.js";

const sealingKey = "unit-test-outbox-mail-sealing-key-00000";

const fakeMailer = (configured = true, fail = false) => ({
    isConfigured: () => configured,
    send: vi.fn(async () => {
        if (fail) throw new Error("smtp down with secret-detail");
        return { accepted: true as const, messageId: "m-1", response: "250 ok" };
    }),
});

const deps = (mailer: MailHandlerDeps["mailer"]): MailHandlerDeps => ({
    mailer,
    webAppUrl: "https://web.example.test",
    adminAppUrl: "https://admin.example.test",
    sealingKey,
});

const doc = (type: string, payload: Record<string, unknown>) =>
    ({
        _id: "507f1f77bcf86cd799439011",
        eventId: "evt-unit-1",
        aggregateType: "user",
        aggregateId: "agg-1",
        type,
        payload,
        status: "processing",
        attempts: 0,
        nextAttemptAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
    }) as never;

describe("sealMailSecret", () => {
    it("round-trips and never contains the plaintext", () => {
        const sealed = sealMailSecret("super-secret-code-123456", sealingKey);
        expect(sealed).not.toContain("super-secret-code-123456");
        expect(unseal(sealed, sealingKey)).toBe("super-secret-code-123456");
    });

    it("fails closed with the wrong key", () => {
        const sealed = sealMailSecret("abc", sealingKey);
        expect(() => unseal(sealed, "wrong-key-wrong-key-wrong-key-00")).toThrow();
    });
});

describe("makeMailHandlers (no database)", () => {
    it("throws (worker retries) on an unresolvable recipient instead of sending", async () => {
        // No database in unit tests: the handler must fail closed (throw)
        // rather than fabricate a recipient or claim a submission. The
        // DB-backed success/failure paths are covered in
        // outbox-delivery.db.test.ts.
        const mailer = fakeMailer(false);
        const handlers = makeMailHandlers(deps(mailer));
        await expect(
            handlers.userGoogleActivated(
                doc(mail_event_types.userGoogleActivated, { userId: "not-an-object-id" }),
            ),
        ).rejects.toThrow(/expired/);
        expect(mailer.send).not.toHaveBeenCalled();
    });

    it("never reaches the mailer with a malformed payload", async () => {
        const mailer = fakeMailer(true, true);
        const handlers = makeMailHandlers(deps(mailer));
        await expect(
            handlers.userPasswordReset(doc(mail_event_types.userPasswordReset, {})),
        ).rejects.toThrow(/expired/);
        expect(mailer.send).not.toHaveBeenCalled();
    });

    it("registers exactly the nine approved types in a fresh registry", () => {
        const registry = new OutboxHandlers();
        const handlers = makeMailHandlers(deps(fakeMailer()));
        registry.register(mail_event_types.userVerificationCode, handlers.userVerificationCode);
        registry.register(mail_event_types.userAlreadyRegistered, handlers.userAlreadyRegistered);
        registry.register(mail_event_types.userGoogleActivated, handlers.userGoogleActivated);
        registry.register(mail_event_types.userPasswordReset, handlers.userPasswordReset);
        registry.register(mail_event_types.userDataExport, handlers.userDataExport);
        registry.register(mail_event_types.userDeletionScheduled, handlers.userDeletionScheduled);
        registry.register(mail_event_types.userAccountErased, handlers.userAccountErased);
        registry.register(mail_event_types.staffInvite, handlers.staffInvite);
        registry.register(mail_event_types.staffPasswordReset, handlers.staffPasswordReset);
        expect(registry.registeredTypes()).toEqual([
            "user.verification_code.requested",
            "user.already_registered_notice",
            "user.google_activated",
            "user.password_reset.requested",
            "user.data_export.requested",
            "user.deletion_scheduled",
            "user.account_erased_notice",
            "staff.invite.requested",
            "staff.password_reset.requested",
        ]);
    });

    it("registers the production registry once and only once (idempotent boot)", () => {
        // server.ts calls this before the scheduler starts; a second call must
        // be a no-op rather than throwing "handler already registered".
        registerMailHandlers();
        const afterFirst = [...outboxHandlers.registeredTypes()].sort();

        expect(afterFirst).toEqual([...Object.values(mail_event_types)].sort());
        expect(() => registerMailHandlers()).not.toThrow();
        expect([...outboxHandlers.registeredTypes()].sort()).toEqual(afterFirst);
    });

    it("has no push/marketing/whatsapp handlers (approval boundary)", () => {
        const types = Object.values(mail_event_types);
        expect(types.some((t) => t.includes("push"))).toBe(false);
        expect(types.some((t) => t.includes("marketing"))).toBe(false);
        expect(types.some((t) => t.includes("whatsapp"))).toBe(false);
        expect(types.some((t) => t.includes("sms"))).toBe(false);
    });
});
