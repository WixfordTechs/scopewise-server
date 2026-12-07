import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import { BadRequestError, InvalidIdError } from "@shared/errors/app.error.js";
import { DeviceService } from "@modules/notifications/services/device.service.js";
import type { DeviceTokenDoc } from "@modules/notifications/models/device-token.model.js";

const repo = vi.hoisted(() => ({
    upsertByToken: vi.fn(),
    findActiveByOwner: vi.fn(),
    findOne: vi.fn(),
    deleteById: vi.fn(),
    deleteMany: vi.fn(),
}));

vi.mock("@modules/notifications/repositories/device-token.repository.js", () => ({
    deviceTokenRepository: repo,
}));

const ownerId = new Types.ObjectId().toHexString();
const deviceId = new Types.ObjectId().toHexString();

const deviceDoc = (overrides: Partial<DeviceTokenDoc> = {}): DeviceTokenDoc =>
    ({
        _id: new Types.ObjectId(deviceId),
        ownerId: new Types.ObjectId(ownerId),
        token: "token-abcdefghijklmnopqrstuvwxyz",
        platform: "web",
        deviceName: "",
        active: true,
        lastSeenAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
        ...overrides,
    }) as DeviceTokenDoc;

beforeEach(() => {
    vi.clearAllMocks();
    repo.upsertByToken.mockResolvedValue(deviceDoc());
    repo.findActiveByOwner.mockResolvedValue([]);
    repo.findOne.mockResolvedValue(null);
    repo.deleteMany.mockResolvedValue(0);
});

describe("DeviceService.register", () => {
    it("trims the token and applies registration defaults", async () => {
        const device = await DeviceService.register(ownerId, {
            token: "  token-abcdefghijklmnopqrstuvwxyz  ",
            deviceName: "  Chrome on Windows  ",
        });

        expect(repo.upsertByToken).toHaveBeenCalledWith(
            "token-abcdefghijklmnopqrstuvwxyz",
            expect.objectContaining({
                ownerId: new Types.ObjectId(ownerId),
                platform: "web",
                deviceName: "Chrome on Windows",
            }),
        );
        expect(device).toBeDefined();
    });

    it("keeps an explicit platform", async () => {
        await DeviceService.register(ownerId, {
            token: "token-abcdefghijklmnopqrstuvwxyz",
            platform: "android",
        });

        expect(repo.upsertByToken).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({ platform: "android" }),
        );
    });

    it("rejects a token that is obviously incomplete", async () => {
        await expect(DeviceService.register(ownerId, { token: "short" })).rejects.toBeInstanceOf(
            BadRequestError,
        );
        expect(repo.upsertByToken).not.toHaveBeenCalled();
    });

    it("rejects a malformed owner id", async () => {
        await expect(
            DeviceService.register("not-an-object-id", {
                token: "token-abcdefghijklmnopqrstuvwxyz",
            }),
        ).rejects.toBeInstanceOf(InvalidIdError);
    });
});

describe("DeviceService.list", () => {
    it("scopes the query to the owner", async () => {
        await DeviceService.list(ownerId);

        const owner = repo.findActiveByOwner.mock.calls[0]?.[0] as Types.ObjectId;
        expect(owner).toBeInstanceOf(Types.ObjectId);
        expect(owner.toHexString()).toBe(ownerId);
    });
});

describe("DeviceService.remove", () => {
    it("returns false when the device is not the caller's", async () => {
        repo.findOne.mockResolvedValue(null);

        await expect(DeviceService.remove(ownerId, deviceId)).resolves.toBe(false);
        expect(repo.deleteById).not.toHaveBeenCalled();
    });

    it("deletes a registration owned by the caller", async () => {
        repo.findOne.mockResolvedValue(deviceDoc());

        await expect(DeviceService.remove(ownerId, deviceId)).resolves.toBe(true);
        expect(repo.findOne).toHaveBeenCalledWith({
            _id: new Types.ObjectId(deviceId),
            ownerId: new Types.ObjectId(ownerId),
        });
        expect(repo.deleteById).toHaveBeenCalledWith(new Types.ObjectId(deviceId));
    });

    it("rejects a malformed device id", async () => {
        await expect(DeviceService.remove(ownerId, "nope")).rejects.toBeInstanceOf(InvalidIdError);
    });
});

describe("DeviceService.removeAll", () => {
    it("removes every registration for the owner", async () => {
        repo.deleteMany.mockResolvedValue(3);

        await expect(DeviceService.removeAll(ownerId)).resolves.toBe(3);
        expect(repo.deleteMany).toHaveBeenCalledWith({ ownerId: new Types.ObjectId(ownerId) });
    });
});
