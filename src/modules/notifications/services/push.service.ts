import { cert, getApps, initializeApp, type App } from "firebase-admin/app";
import { getMessaging, type Messaging } from "firebase-admin/messaging";
import { Types } from "mongoose";
import { firebaseConfig } from "@config/firebase.js";
import { InvalidIdError, ServiceUnavailableError } from "@shared/errors/app.error.js";
import { logger } from "@utils/logger.js";
import type { DeviceTokenDoc } from "@modules/notifications/models/device-token.model.js";
import { deviceTokenRepository } from "@modules/notifications/repositories/device-token.repository.js";

/**
 * Error codes meaning "this registration can never work again".
 *
 * Both spellings are listed — the SDK's normalised names and the raw server
 * codes — so an SDK upgrade that changes which one surfaces cannot quietly stop
 * dead tokens from being retired.
 */
const dead_token_codes: ReadonlySet<string> = new Set([
    "messaging/invalid-argument",
    "messaging/registration-token-not-registered",
    "messaging/invalid-registration-token",
    "messaging/unregistered",
]);

/** FCM accepts at most 500 tokens per multicast call. */
const multicast_limit = 500;

export interface PushMessage {
    readonly title: string;
    readonly body: string;
    /** Extra key/value data the client reads when the notification is opened. */
    readonly data?: Readonly<Record<string, string>>;
}

export interface PushResult {
    readonly sent: number;
    readonly failed: number;
    /** Tokens FCM rejected as permanently invalid; they are now inactive. */
    readonly deactivated: number;
    /** True when credentials are absent; nothing was read or sent. */
    readonly skipped: boolean;
}

const emptyResult = (skipped: boolean): PushResult => ({
    sent: 0,
    failed: 0,
    deactivated: 0,
    skipped,
});

/**
 * Firebase Cloud Messaging.
 *
 * Degrades quietly: without credentials the API still boots and every other
 * feature works. A notification is a convenience, never a reason to fail a
 * request that already did its real work — so a failed batch is logged and
 * counted, not thrown.
 */
export class PushService {
    private static app: App | null = null;
    private static client: Messaging | null = null;

    /** True when a complete service account is configured. */
    public static isConfigured(): boolean {
        return firebaseConfig !== null;
    }

    /**
     * Fetches an OAuth token from the service account.
     *
     * Used at boot to catch a malformed key or a revoked account early, without
     * sending a notification to anyone.
     *
     * @returns `false` when push is disabled.
     */
    public static async verify(): Promise<boolean> {
        if (!firebaseConfig) return false;

        const credential = PushService.application().options.credential;
        if (!credential) return false;

        await credential.getAccessToken();
        return true;
    }

    /** Sends to every active device of one account. */
    public static sendToUser(ownerId: string, message: PushMessage): Promise<PushResult> {
        return PushService.sendToUsers([ownerId], message);
    }

    /**
     * Sends to every active device of the given accounts.
     *
     * One multicast per 500 tokens rather than a loop per token: FCM returns a
     * per-token result, which is how dead registrations are discovered.
     */
    public static async sendToUsers(
        ownerIds: readonly string[],
        message: PushMessage,
    ): Promise<PushResult> {
        if (!firebaseConfig) {
            logger.debug("push skipped: firebase is not configured");
            return emptyResult(true);
        }
        if (ownerIds.length === 0) return emptyResult(false);
        if (ownerIds.some((ownerId) => !Types.ObjectId.isValid(ownerId))) {
            throw new InvalidIdError("Invalid user id");
        }

        const owners = ownerIds.map((ownerId) => new Types.ObjectId(ownerId));
        const tokens = await deviceTokenRepository.findActiveByOwners(owners);
        if (tokens.length === 0) return emptyResult(false);

        return PushService.deliver(tokens, message);
    }

    /** Chunks the audience and aggregates the outcome. */
    private static async deliver(
        tokens: readonly DeviceTokenDoc[],
        message: PushMessage,
    ): Promise<PushResult> {
        const messaging = PushService.clientInstance();
        const rejected: string[] = [];
        let sent = 0;
        let failed = 0;

        for (let index = 0; index < tokens.length; index += multicast_limit) {
            const chunk = tokens.slice(index, index + multicast_limit);

            try {
                const response = await messaging.sendEachForMulticast({
                    tokens: chunk.map((row) => row.token),
                    notification: { title: message.title, body: message.body },
                    ...(message.data ? { data: { ...message.data } } : {}),
                });

                sent += response.successCount;
                failed += response.failureCount;

                response.responses.forEach((result, offset) => {
                    // Retrying cannot fix a token that is gone or malformed, so
                    // its row is retired. Transient failures (network, quota)
                    // are left active; the next send will try again.
                    if (result.error && dead_token_codes.has(String(result.error.code))) {
                        const row = chunk[offset];
                        if (row) rejected.push(row.token);
                    }
                });
            } catch (err) {
                // An auth or network failure affects the whole batch. Count it
                // and keep going: one unavailable batch must not abort a send
                // that other batches can still complete.
                failed += chunk.length;
                logger.error({ err, batchSize: chunk.length }, "push batch failed");
            }
        }

        const deactivated =
            rejected.length > 0 ? await deviceTokenRepository.deactivateByTokens(rejected) : 0;
        if (deactivated > 0) {
            logger.info({ deactivated }, "deactivated tokens firebase rejected");
        }
        if (failed > 0) {
            logger.warn({ sent, failed, deactivated }, "some push notifications failed");
        }

        return { sent, failed, deactivated, skipped: false };
    }

    /** The Firebase app, initialised once from the service account. */
    private static application(): App {
        if (PushService.app) return PushService.app;

        const config = firebaseConfig;
        if (!config) throw new ServiceUnavailableError("Push notifications are not configured");

        PushService.app =
            getApps()[0] ??
            initializeApp({
                // A fresh object: `cert()` normalises `projectId` onto the
                // service account it receives, and `firebaseConfig` is frozen.
                credential: cert({
                    projectId: config.projectId,
                    clientEmail: config.clientEmail,
                    privateKey: config.privateKey,
                }),
            });
        return PushService.app;
    }

    /** The lazily created messaging client. */
    private static clientInstance(): Messaging {
        PushService.client ??= getMessaging(PushService.application());
        return PushService.client;
    }
}
