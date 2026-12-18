import { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import {
    OutboxHandlers,
    outbox_max_attempts,
    outboxService,
} from "@shared/outbox/outbox.service.js";
import { makeOutboxJob } from "@shared/outbox/outbox.worker.js";
import { withTransaction } from "@shared/database/transaction.js";
import { StaffNotificationModel } from "@modules/notifications/models/staff-notification.model.js";
import { notificationsService } from "@modules/notifications/notifications.service.js";
import {
    defaultMailHandlerDeps,
    mail_event_types,
    makeMailHandlers,
    sealMailSecret,
    type MailHandlerDeps,
} from "@modules/notifications/mail-handlers.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserTokenModel } from "@modules/user-auth/models/user-token.model.js";
import { UserVerificationCodeModel } from "@modules/user-auth/models/user-verification-code.model.js";
import { hashToken } from "@shared/security/token.service.js";
import { logger } from "@utils/logger.js";
import { connectIsolatedDb } from "./helpers.js";

let cleanup: () => Promise<void>;

// Same formula as UserVerificationService.hashCode (not exported).
const hashCodeForTest = (userId: string, code: string): string => hashToken(`${userId}:${code}`);

const sealingKey = defaultMailHandlerDeps().sealingKey;

interface SentMail {
    to: string;
    subject: string;
    text: string;
}

const makeFakeMailer = () => {
    const sent: SentMail[] = [];
    let failNext = false;
    const mailer = {
        isConfigured: () => true,
        send: vi.fn(async (message: SentMail) => {
            if (failNext) {
                failNext = false;
                throw new Error("smtp submission refused");
            }
            sent.push(message);
            return { accepted: true as const, messageId: "msg-1", response: "250 ok" };
        }),
    };
    return {
        mailer,
        sent,
        failNextSend: () => {
            failNext = true;
        },
    };
};

const depsWith = (mailer: MailHandlerDeps["mailer"]): MailHandlerDeps => ({
    mailer,
    webAppUrl: "https://web.example.test",
    adminAppUrl: "https://admin.example.test",
    sealingKey,
});

const runTick = async (handlers: OutboxHandlers) => {
    const job = makeOutboxJob(1_000, handlers);
    await job.run({ signal: new AbortController().signal, attempt: 1 });
};

const enqueueMail = (
    type: string,
    payload: Record<string, unknown>,
    dedupeKey: string,
    aggregateType = "user",
    aggregateId = "agg-1",
) => outboxService.enqueue({ aggregateType, aggregateId, type, payload, dedupeKey });

beforeAll(async () => {
    cleanup = await connectIsolatedDb("outbox-delivery");
    await Promise.all([
        OutboxModel.init(),
        StaffNotificationModel.init(),
        UserModel.init(),
        UserTokenModel.init(),
        UserVerificationCodeModel.init(),
    ]);
});

afterAll(async () => {
    await cleanup();
});

beforeEach(async () => {
    await OutboxModel.deleteMany({});
    await StaffNotificationModel.deleteMany({});
    await UserModel.deleteMany({});
    await UserTokenModel.deleteMany({});
    await UserVerificationCodeModel.deleteMany({});
});

describe("worker reliability (M2-T07)", () => {
    it("releases a stuck claim without losing the event, counting the crashed attempt", async () => {
        const doc = await enqueueMail("test.stuck", { n: 1 }, "stuck-1");
        const [claimed] = await outboxService.claimBatch("worker-crash", 10);
        expect(claimed?.eventId).toBe(doc.eventId);

        // Worker "dies": row stays processing with an old claimedAt.
        await OutboxModel.updateOne(
            { _id: doc._id },
            { $set: { claimedAt: new Date(Date.now() - 11 * 60_000) } },
        );

        const handlers = new OutboxHandlers();
        const seen: string[] = [];
        handlers.register("test.stuck", async (row) => {
            seen.push(row.eventId);
        });
        // Tick 1 releases the stuck claim; the released row is due
        // immediately, so tick 2 claims and delivers it.
        await runTick(handlers);
        await runTick(handlers);

        expect(seen).toEqual([doc.eventId]);
        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("delivered");
        // Crashed attempt was counted before redelivery.
        expect(stored?.attempts).toBe(1);
    });

    it("dead-letters a repeatedly stuck event instead of looping forever", async () => {
        const doc = await enqueueMail("test.stuck-dead", {}, "stuck-dead-1");
        for (let i = 0; i < outbox_max_attempts; i++) {
            await outboxService.claimBatch("worker-crash", 10);
            await OutboxModel.updateOne(
                { _id: doc._id },
                { $set: { claimedAt: new Date(Date.now() - 11 * 60_000) } },
            );
            const released = await outboxService.releaseStuck(new Date());
            expect(released.released).toBe(1);
        }
        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("failed");
        expect(stored?.attempts).toBe(outbox_max_attempts);
        expect(stored?.lastError).toContain("stuck lease");
    });

    it("leaves no-handler events pending without consuming attempts", async () => {
        const doc = await enqueueMail("test.no-handler-2", {}, "no-handler-2");
        const handlers = new OutboxHandlers();
        await runTick(handlers);
        await runTick(handlers);
        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("pending");
        expect(stored?.attempts).toBe(0);
        expect(stored?.claimedBy).toBeUndefined();
    });

    it("retries a failing handler with backoff, then delivers", async () => {
        const doc = await enqueueMail("test.flaky", {}, "flaky-1");
        const handlers = new OutboxHandlers();
        let calls = 0;
        handlers.register("test.flaky", async () => {
            calls += 1;
            if (calls === 1) throw new Error("transient smtp down");
        });

        await runTick(handlers);
        let stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("pending");
        expect(stored?.attempts).toBe(1);
        expect(stored?.lastError).toContain("transient");
        expect(stored?.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

        // Due again: deliver on second attempt.
        await OutboxModel.updateOne({ _id: doc._id }, { $set: { nextAttemptAt: new Date(0) } });
        await runTick(handlers);
        stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("delivered");
        expect(calls).toBe(2);
    });

    it("two workers racing one batch deliver each event once", async () => {
        for (let i = 0; i < 5; i++) {
            await enqueueMail("test.race", { i }, `race-${i}`);
        }
        const delivered: string[] = [];
        const makeHandlers = () => {
            const registry = new OutboxHandlers();
            registry.register("test.race", async (row) => {
                delivered.push(row.eventId);
            });
            return registry;
        };
        await Promise.all([runTick(makeHandlers()), runTick(makeHandlers())]);
        expect(new Set(delivered).size).toBe(5);
        expect(delivered).toHaveLength(5);
    });

    it("rolls back the outbox row with the business transaction and sends nothing", async () => {
        const fake = makeFakeMailer();
        const handlers = new OutboxHandlers();
        handlers.register(
            mail_event_types.userVerificationCode,
            makeMailHandlers(depsWith(fake.mailer)).userVerificationCode,
        );

        await expect(
            withTransaction(async (session) => {
                await outboxService.enqueue(
                    {
                        aggregateType: "user",
                        aggregateId: "rollback-user",
                        type: mail_event_types.userVerificationCode,
                        payload: { userId: "rollback-user", sealedCode: "x" },
                        dedupeKey: "rollback-1",
                    },
                    { session },
                );
                // No external side effect inside the callback.
                expect(fake.sent).toHaveLength(0);
                throw new Error("business failed");
            }),
        ).rejects.toThrow("business failed");

        await runTick(handlers);
        expect(fake.sent).toHaveLength(0);
        expect(await OutboxModel.countDocuments({ dedupeKey: "rollback-1" })).toBe(0);
    });
});

describe("approved mail handlers (M2-T07/T08)", () => {
    it("submits a verification code email only while the hashed code is live, secrets sealed at rest", async () => {
        const user = await UserModel.create({
            email: "pending@example.test",
            name: "Pending Person",
            status: "pending",
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
        });
        const code = "424242";
        await UserVerificationCodeModel.create({
            _id: user._id,
            codeHash: hashCodeForTest(user._id.toString(), code),
            codeExpiresAt: new Date(Date.now() + 10 * 60_000),
            failedAttempts: 0,
            lastSentAt: new Date(),
            windowStartedAt: new Date(),
            sentInWindow: 1,
            purgeAt: new Date(Date.now() + 3_600_000),
        });

        const doc = await outboxService.enqueue({
            aggregateType: "user",
            aggregateId: user._id.toString(),
            type: mail_event_types.userVerificationCode,
            payload: {
                userId: user._id.toString(),
                sealedCode: sealMailSecret(code, sealingKey),
            },
            dedupeKey: "verify-mail-1",
        });
        // Plaintext code never appears in the stored payload.
        expect(JSON.stringify(doc.payload)).not.toContain(code);

        const fake = makeFakeMailer();
        const handlers = new OutboxHandlers();
        handlers.register(
            mail_event_types.userVerificationCode,
            makeMailHandlers(depsWith(fake.mailer)).userVerificationCode,
        );
        await runTick(handlers);

        expect(fake.sent).toHaveLength(1);
        expect(fake.sent[0]?.to).toBe("pending@example.test");
        expect(fake.sent[0]?.text).toContain(code);
        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("delivered");
    });

    it("refuses to mail an expired verification code (no false delivery)", async () => {
        const user = await UserModel.create({
            email: "expired@example.test",
            name: "Expired Person",
            status: "pending",
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
        });
        const code = "111111";
        await UserVerificationCodeModel.create({
            _id: user._id,
            codeHash: hashCodeForTest(user._id.toString(), code),
            codeExpiresAt: new Date(Date.now() - 1_000),
            failedAttempts: 0,
            lastSentAt: new Date(),
            windowStartedAt: new Date(),
            sentInWindow: 1,
            purgeAt: new Date(Date.now() + 3_600_000),
        });
        await enqueueMail(
            mail_event_types.userVerificationCode,
            {
                userId: user._id.toString(),
                sealedCode: sealMailSecret(code, sealingKey),
            },
            "verify-expired-1",
            "user",
            user._id.toString(),
        );

        const fake = makeFakeMailer();
        const handlers = new OutboxHandlers();
        handlers.register(
            mail_event_types.userVerificationCode,
            makeMailHandlers(depsWith(fake.mailer)).userVerificationCode,
        );
        await runTick(handlers);
        expect(fake.sent).toHaveLength(0);
    });

    it("submits a password-reset email from the sealed token only while the hash is usable", async () => {
        const user = await UserModel.create({
            email: "reset@example.test",
            name: "Reset Person",
            status: "active",
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
        });
        const token = "reset-token-plaintext-1234567890";
        await UserTokenModel.create({
            userId: user._id,
            purpose: "password_reset",
            tokenHash: hashToken(token),
            expiresAt: new Date(Date.now() + 3_600_000),
        });
        const doc = await enqueueMail(
            mail_event_types.userPasswordReset,
            {
                userId: user._id.toString(),
                sealedToken: sealMailSecret(token, sealingKey),
            },
            "reset-mail-1",
            "user",
            user._id.toString(),
        );
        expect(JSON.stringify(doc.payload)).not.toContain(token);

        const fake = makeFakeMailer();
        const handlers = new OutboxHandlers();
        handlers.register(
            mail_event_types.userPasswordReset,
            makeMailHandlers(depsWith(fake.mailer)).userPasswordReset,
        );
        await runTick(handlers);
        expect(fake.sent).toHaveLength(1);
        expect(fake.sent[0]?.text).toContain(`/reset-password?token=${token}`);
    });

    it("records an unconfigured mail transport as retry, never as a delivery", async () => {
        const user = await UserModel.create({
            email: "no-smtp@example.test",
            name: "No SMTP",
            status: "active",
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
        });
        const doc = await enqueueMail(
            mail_event_types.userGoogleActivated,
            { userId: user._id.toString() },
            "google-no-smtp-1",
            "user",
            user._id.toString(),
        );

        const fake = makeFakeMailer();
        const handlers = new OutboxHandlers();
        handlers.register(
            mail_event_types.userGoogleActivated,
            makeMailHandlers(depsWith({ isConfigured: () => false, send: fake.mailer.send }))
                .userGoogleActivated,
        );
        await runTick(handlers);

        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("pending");
        expect(stored?.attempts).toBe(1);
        // The transport was never asked to send: no false acceptance either.
        expect(fake.mailer.send).not.toHaveBeenCalled();
    });

    it("writes no recipient, code or token into delivery records", async () => {
        const user = await UserModel.create({
            email: "private.person@example.test",
            name: "Private Person",
            status: "pending",
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
        });
        const code = "313373";
        await UserVerificationCodeModel.create({
            _id: user._id,
            codeHash: hashCodeForTest(user._id.toString(), code),
            codeExpiresAt: new Date(Date.now() + 10 * 60_000),
            failedAttempts: 0,
            lastSentAt: new Date(),
            windowStartedAt: new Date(),
            sentInWindow: 1,
            purgeAt: new Date(Date.now() + 3_600_000),
        });
        await outboxService.enqueue({
            aggregateType: "user",
            aggregateId: user._id.toString(),
            type: mail_event_types.userVerificationCode,
            payload: {
                userId: user._id.toString(),
                sealedCode: sealMailSecret(code, sealingKey),
            },
            dedupeKey: "verify-log-privacy-1",
        });

        const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
        const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
        const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
        let serialised: string;
        try {
            const fake = makeFakeMailer();
            const handlers = new OutboxHandlers();
            handlers.register(
                mail_event_types.userVerificationCode,
                makeMailHandlers(depsWith(fake.mailer)).userVerificationCode,
            );
            await runTick(handlers);
            // Delivery actually happened (so the log assertion is meaningful).
            expect(fake.sent).toHaveLength(1);
            // Snapshot BEFORE restoring: mockRestore clears recorded calls.
            serialised = JSON.stringify([
                ...info.mock.calls,
                ...warn.mock.calls,
                ...error.mock.calls,
            ]);
        } finally {
            info.mockRestore();
            warn.mockRestore();
            error.mockRestore();
        }
        for (const sensitive of [
            "private.person@example.test",
            code,
            "verification code",
            "Sealed",
        ]) {
            expect(serialised).not.toContain(sensitive);
        }
        // Operational correlation stays: the event type/id are logged.
        expect(serialised).toContain(mail_event_types.userVerificationCode);
    });

    it("records SMTP submission failure for retry instead of claiming success", async () => {
        const user = await UserModel.create({
            email: "smtp-fail@example.test",
            name: "Fail Person",
            status: "active",
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
        });
        const doc = await enqueueMail(
            mail_event_types.userGoogleActivated,
            { userId: user._id.toString() },
            "google-smtp-fail-1",
            "user",
            user._id.toString(),
        );

        const fake = makeFakeMailer();
        fake.failNextSend();
        const handlers = new OutboxHandlers();
        handlers.register(
            mail_event_types.userGoogleActivated,
            makeMailHandlers(depsWith(fake.mailer)).userGoogleActivated,
        );
        await runTick(handlers);

        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("pending");
        expect(stored?.attempts).toBe(1);
        expect(fake.sent).toHaveLength(0);
    });
});

describe("staff notifications service (M2-T07)", () => {
    const staff = (id: string) =>
        ({
            id,
            name: "Staff Person",
            role: "analyst",
            email: "staff@example.test",
        }) as Parameters<typeof notificationsService.getFeed>[0];

    it("counts unread across the whole inbox, not just the returned page", async () => {
        const recipient = new Types.ObjectId();
        for (let i = 0; i < 3; i++) {
            await StaffNotificationModel.create({
                recipientId: recipient,
                title: `New ${i}`,
                subtitle: "",
                icon: "clock" as const,
                tone: "blue" as const,
                href: "/queue",
            });
        }
        await StaffNotificationModel.create({
            recipientId: recipient,
            title: "Read one",
            subtitle: "",
            icon: "clock" as const,
            tone: "blue" as const,
            href: "/queue",
            readAt: new Date(),
        });

        const feed = await notificationsService.getFeed(staff(recipient.toString()), { limit: 2 });
        expect(feed.items).toHaveLength(2);
        expect(feed.unreadCount).toBe(3);
    });

    it("creates idempotently per source event (at-least-once safe)", async () => {
        const recipient = new Types.ObjectId().toString();
        const input = {
            recipientId: recipient,
            title: "Review assigned",
            icon: "queue" as const,
            tone: "blue" as const,
            href: "/queue",
            sourceEventId: "evt-staff-1",
        };
        const first = await notificationsService.createNotification(input);
        const second = await notificationsService.createNotification(input);
        expect(second?._id.toString()).toBe(first?._id.toString());
        expect(await StaffNotificationModel.countDocuments({ sourceEventId: "evt-staff-1" })).toBe(
            1,
        );
    });

    it("never exposes another recipient's notifications", async () => {
        const mine = new Types.ObjectId();
        const theirs = new Types.ObjectId();
        await StaffNotificationModel.create({
            recipientId: theirs,
            title: "Theirs secret",
            subtitle: "",
            icon: "flag" as const,
            tone: "red" as const,
            href: "/queue",
        });
        await StaffNotificationModel.create({
            recipientId: mine,
            title: "Mine visible",
            subtitle: "",
            icon: "clock" as const,
            tone: "green" as const,
            href: "/queue",
        });
        const feed = await notificationsService.getFeed(staff(mine.toString()), { limit: 10 });
        expect(feed.items.map((i) => i.title)).toEqual(["Mine visible"]);
    });
});
