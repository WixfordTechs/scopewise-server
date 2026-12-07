import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import type { DeviceTokenDoc } from "@modules/notifications/models/device-token.model.js";

const mocks = vi.hoisted(() => {
    const sendEachForMulticast = vi.fn();
    const getAccessToken = vi.fn();
    const initializeApp = vi.fn(() => ({ options: { credential: { getAccessToken } } }));
    const getApps = vi.fn((): unknown[] => []);
    const getMessaging = vi.fn(() => ({ sendEachForMulticast }));
    const cert = vi.fn(() => ({}));
    const repo = {
        findActiveByOwners: vi.fn(),
        deactivateByTokens: vi.fn(),
    };
    return {
        sendEachForMulticast,
        getAccessToken,
        initializeApp,
        getApps,
        getMessaging,
        cert,
        repo,
    };
});

vi.mock("firebase-admin/app", () => ({
    cert: mocks.cert,
    getApps: mocks.getApps,
    initializeApp: mocks.initializeApp,
}));
vi.mock("firebase-admin/messaging", () => ({ getMessaging: mocks.getMessaging }));
vi.mock("@modules/notifications/repositories/device-token.repository.js", () => ({
    deviceTokenRepository: mocks.repo,
}));

const firebaseEnv: Readonly<Record<string, string>> = {
    FIREBASE_PROJECT_ID: "test-project",
    FIREBASE_CLIENT_EMAIL: "firebase@test-project.iam.gserviceaccount.com",
    FIREBASE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nkey\\n-----END PRIVATE KEY-----\\n",
};

const loadService = async () => {
    vi.resetModules();
    const [{ PushService }, errors] = await Promise.all([
        import("@modules/notifications/services/push.service.js"),
        import("@shared/errors/app.error.js"),
    ]);
    return { PushService, errors };
};

const device = (token: string): DeviceTokenDoc =>
    ({
        _id: new Types.ObjectId(),
        ownerId: new Types.ObjectId(),
        token,
        platform: "web",
        deviceName: "",
        active: true,
        lastSeenAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
    }) as DeviceTokenDoc;

const successResponses = (count: number): object[] => Array.from({ length: count }, () => ({}));

beforeEach(() => {
    vi.clearAllMocks();
    mocks.repo.findActiveByOwners.mockResolvedValue([]);
    mocks.repo.deactivateByTokens.mockResolvedValue(0);
    mocks.sendEachForMulticast.mockResolvedValue({
        successCount: 0,
        failureCount: 0,
        responses: [],
    });
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("PushService without credentials", () => {
    beforeEach(() => {
        for (const key of Object.keys(firebaseEnv)) delete process.env[key];
    });

    it("reports itself as unconfigured", async () => {
        const { PushService } = await loadService();

        expect(PushService.isConfigured()).toBe(false);
    });

    it("skips a send without touching the database", async () => {
        const { PushService } = await loadService();

        await expect(
            PushService.sendToUsers([new Types.ObjectId().toHexString()], {
                title: "Hi",
                body: "There",
            }),
        ).resolves.toEqual({ sent: 0, failed: 0, deactivated: 0, skipped: true });
        expect(mocks.repo.findActiveByOwners).not.toHaveBeenCalled();
    });

    it("returns false from verify", async () => {
        const { PushService } = await loadService();

        await expect(PushService.verify()).resolves.toBe(false);
        expect(mocks.getAccessToken).not.toHaveBeenCalled();
    });
});

describe("PushService with credentials", () => {
    beforeEach(() => {
        for (const [key, value] of Object.entries(firebaseEnv)) vi.stubEnv(key, value);
    });

    it("verifies the service account by fetching an OAuth token", async () => {
        const { PushService } = await loadService();

        await expect(PushService.verify()).resolves.toBe(true);
        expect(mocks.getAccessToken).toHaveBeenCalledTimes(1);
    });

    it("sends a multicast and deactivates rejected tokens", async () => {
        mocks.repo.findActiveByOwners.mockResolvedValue([
            device("token-alive"),
            device("token-dead"),
        ]);
        mocks.sendEachForMulticast.mockResolvedValue({
            successCount: 1,
            failureCount: 1,
            responses: [{}, { error: { code: "messaging/registration-token-not-registered" } }],
        });
        mocks.repo.deactivateByTokens.mockResolvedValue(1);
        const { PushService } = await loadService();
        const ownerId = new Types.ObjectId().toHexString();

        const result = await PushService.sendToUser(ownerId, {
            title: "Hello",
            body: "World",
            data: { screen: "home" },
        });

        expect(mocks.sendEachForMulticast).toHaveBeenCalledWith({
            tokens: ["token-alive", "token-dead"],
            notification: { title: "Hello", body: "World" },
            data: { screen: "home" },
        });
        expect(mocks.repo.deactivateByTokens).toHaveBeenCalledWith(["token-dead"]);
        expect(result).toEqual({ sent: 1, failed: 1, deactivated: 1, skipped: false });
    });

    it("keeps tokens active after a transient failure", async () => {
        mocks.repo.findActiveByOwners.mockResolvedValue([device("token-a")]);
        mocks.sendEachForMulticast.mockResolvedValue({
            successCount: 0,
            failureCount: 1,
            responses: [{ error: { code: "messaging/internal-error" } }],
        });
        const { PushService } = await loadService();

        const result = await PushService.sendToUser(new Types.ObjectId().toHexString(), {
            title: "Hello",
            body: "World",
        });

        expect(mocks.repo.deactivateByTokens).not.toHaveBeenCalled();
        expect(result.deactivated).toBe(0);
        expect(result.failed).toBe(1);
    });

    it("splits audiences into batches of 500", async () => {
        const tokens = Array.from({ length: 501 }, (_, index) => device(`token-${index}`));
        mocks.repo.findActiveByOwners.mockResolvedValue(tokens);
        mocks.sendEachForMulticast
            .mockResolvedValueOnce({
                successCount: 500,
                failureCount: 0,
                responses: successResponses(500),
            })
            .mockResolvedValueOnce({
                successCount: 1,
                failureCount: 0,
                responses: successResponses(1),
            });
        const { PushService } = await loadService();

        const result = await PushService.sendToUser(new Types.ObjectId().toHexString(), {
            title: "Hello",
            body: "World",
        });

        expect(mocks.sendEachForMulticast).toHaveBeenCalledTimes(2);
        expect(result).toMatchObject({ sent: 501, failed: 0, deactivated: 0 });
    });

    it("counts a failed batch instead of throwing", async () => {
        mocks.repo.findActiveByOwners.mockResolvedValue([device("token-a"), device("token-b")]);
        mocks.sendEachForMulticast.mockRejectedValue(new Error("unavailable"));
        const { PushService } = await loadService();

        const result = await PushService.sendToUser(new Types.ObjectId().toHexString(), {
            title: "Hello",
            body: "World",
        });

        expect(result).toEqual({ sent: 0, failed: 2, deactivated: 0, skipped: false });
    });

    it("rejects a malformed owner id", async () => {
        const { PushService, errors } = await loadService();

        await expect(
            PushService.sendToUsers(["not-an-object-id"], { title: "Hi", body: "There" }),
        ).rejects.toBeInstanceOf(errors.InvalidIdError);
    });

    it("returns an empty result when the audience has no devices", async () => {
        const { PushService } = await loadService();

        await expect(
            PushService.sendToUser(new Types.ObjectId().toHexString(), {
                title: "Hi",
                body: "There",
            }),
        ).resolves.toEqual({ sent: 0, failed: 0, deactivated: 0, skipped: false });
        expect(mocks.sendEachForMulticast).not.toHaveBeenCalled();
    });
});
