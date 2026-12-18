import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import { BadRequestError, ServiceUnavailableError } from "@shared/errors/app.error.js";
import { MediaService } from "@modules/media/services/media.service.js";
import type { MediaDoc } from "@modules/media/models/media.model.js";

const mocks = vi.hoisted(() => ({
    storage: {
        isConfigured: vi.fn(),
        upload: vi.fn(),
        destroy: vi.fn(),
    },
    repo: {
        create: vi.fn(),
        findOne: vi.fn(),
        findById: vi.fn(),
        updateById: vi.fn(),
        deleteById: vi.fn(),
    },
}));

vi.mock("@shared/media/cloudinary.storage.js", () => ({ mediaStorage: mocks.storage }));
vi.mock("@modules/media/repositories/media.repository.js", () => ({
    mediaRepository: mocks.repo,
}));

const storedMedia = {
    url: "https://res.cloudinary.com/test-cloud/image/upload/v1/scopewise/avatars/user-1.png",
    publicId: "scopewise/avatars/user-1",
    resourceType: "image",
    deliveryType: "upload",
    format: "png",
    bytes: 3,
    width: 1,
    height: 1,
};

const assetDoc = (overrides: Partial<MediaDoc> = {}): MediaDoc =>
    ({
        _id: new Types.ObjectId(),
        publicId: "scopewise/avatars/user-1",
        url: storedMedia.url,
        scope: "avatars",
        resourceType: "image",
        deliveryType: "upload",
        format: "png",
        bytes: 3,
        width: 1,
        height: 1,
        status: "active",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        ...overrides,
    }) as MediaDoc;

beforeEach(() => {
    vi.clearAllMocks();
    mocks.storage.isConfigured.mockReturnValue(true);
    mocks.storage.upload.mockResolvedValue(storedMedia);
    mocks.storage.destroy.mockResolvedValue(true);
    mocks.repo.create.mockImplementation(async (data: Partial<MediaDoc>) =>
        assetDoc(data as Partial<MediaDoc>),
    );
});

describe("MediaService.upload", () => {
    it("stores the file and records an active row", async () => {
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
        const asset = await MediaService.upload({
            bytes: pngBytes,
            scope: "avatars",
            filename: "user.png",
        });

        expect(mocks.storage.upload).toHaveBeenCalledWith({
            bytes: pngBytes,
            scope: "avatars",
            filename: "user.png",
        });
        expect(mocks.repo.create).toHaveBeenCalledWith(
            expect.objectContaining({
                publicId: storedMedia.publicId,
                status: "active",
                scope: "avatars",
            }),
        );
        expect(asset).toMatchObject({
            publicId: storedMedia.publicId,
            scope: "avatars",
            createdAt: "2026-01-01T00:00:00.000Z",
        });
    });

    it("refuses when storage is not configured", async () => {
        mocks.storage.isConfigured.mockReturnValue(false);

        await expect(
            MediaService.upload({ bytes: Buffer.from("abc"), scope: "avatars" }),
        ).rejects.toBeInstanceOf(ServiceUnavailableError);
        expect(mocks.storage.upload).not.toHaveBeenCalled();
    });

    it("rejects an unsafe scope before uploading", async () => {
        await expect(
            MediaService.upload({ bytes: Buffer.from("abc"), scope: "../etc" }),
        ).rejects.toBeInstanceOf(BadRequestError);
        expect(mocks.storage.upload).not.toHaveBeenCalled();
    });

    it("rejects files above the size ceiling", async () => {
        await expect(
            MediaService.upload({ bytes: Buffer.alloc(10 * 1024 * 1024 + 1), scope: "avatars" }),
        ).rejects.toThrow(/larger than/);
        expect(mocks.storage.upload).not.toHaveBeenCalled();
    });

    it("destroys the upload when the row cannot be written", async () => {
        const failure = new Error("duplicate key");
        mocks.repo.create.mockRejectedValue(failure);

        await expect(
            MediaService.upload({ bytes: Buffer.from("abc"), scope: "avatars" }),
        ).rejects.toBe(failure);

        expect(mocks.storage.destroy).toHaveBeenCalledWith(storedMedia.publicId);
    });
});

describe("MediaService.remove", () => {
    it("tombstones, destroys, then removes the row", async () => {
        const doc = assetDoc();
        mocks.repo.findOne.mockResolvedValue(doc);

        await expect(MediaService.remove(doc.publicId)).resolves.toBe(true);

        const updateAt = mocks.repo.updateById.mock.invocationCallOrder[0] ?? 0;
        const destroyAt = mocks.storage.destroy.mock.invocationCallOrder[0] ?? 0;
        const deleteAt = mocks.repo.deleteById.mock.invocationCallOrder[0] ?? 0;

        expect(mocks.repo.updateById).toHaveBeenCalledWith(doc._id, { status: "deleting" });
        expect(updateAt).toBeLessThan(destroyAt);
        expect(destroyAt).toBeLessThan(deleteAt);
        expect(mocks.repo.deleteById).toHaveBeenCalledWith(doc._id);
    });

    it("keeps the tombstone when the destroy fails, so the sweep retries", async () => {
        const doc = assetDoc();
        const failure = new ServiceUnavailableError("storage down");
        mocks.repo.findOne.mockResolvedValue(doc);
        mocks.storage.destroy.mockRejectedValue(failure);

        await expect(MediaService.remove(doc.publicId)).rejects.toBe(failure);

        expect(mocks.repo.updateById).toHaveBeenCalledWith(doc._id, { status: "deleting" });
        expect(mocks.repo.deleteById).not.toHaveBeenCalled();
    });

    it("does not rewrite an existing tombstone", async () => {
        const doc = assetDoc({ status: "deleting" });
        mocks.repo.findOne.mockResolvedValue(doc);

        await MediaService.remove(doc.publicId);

        expect(mocks.repo.updateById).not.toHaveBeenCalled();
        expect(mocks.storage.destroy).toHaveBeenCalledWith(doc.publicId);
        expect(mocks.repo.deleteById).toHaveBeenCalledWith(doc._id);
    });

    it("cleans up an untracked asset and reports false", async () => {
        mocks.repo.findOne.mockResolvedValue(null);

        await expect(MediaService.remove("scopewise/avatars/orphan")).resolves.toBe(false);

        expect(mocks.storage.destroy).toHaveBeenCalledWith("scopewise/avatars/orphan");
        expect(mocks.repo.deleteById).not.toHaveBeenCalled();
    });

    it("requires a public id", async () => {
        await expect(MediaService.remove("   ")).rejects.toBeInstanceOf(BadRequestError);
    });

    it("removeById returns false for an unknown id", async () => {
        mocks.repo.findById.mockResolvedValue(null);

        await expect(MediaService.removeById(new Types.ObjectId().toHexString())).resolves.toBe(
            false,
        );
        expect(mocks.storage.destroy).not.toHaveBeenCalled();
    });
});

describe("MediaService.discardRemoved", () => {
    const kept = "https://res.cloudinary.com/test-cloud/image/upload/v1/scopewise/avatars/kept.jpg";
    const dropped =
        "https://res.cloudinary.com/test-cloud/image/upload/v1/scopewise/avatars/dropped.jpg";

    it("destroys uploads that disappeared from the document", async () => {
        mocks.repo.findOne.mockResolvedValue(null);

        const removed = await MediaService.discardRemoved(
            [{ avatar: kept, gallery: [dropped] }],
            [{ avatar: kept }],
        );

        expect(removed).toBe(1);
        expect(mocks.storage.destroy).toHaveBeenCalledTimes(1);
        expect(mocks.storage.destroy).toHaveBeenCalledWith("scopewise/avatars/dropped");
    });

    it("ignores unchanged and foreign URLs", async () => {
        mocks.repo.findOne.mockResolvedValue(null);

        const removed = await MediaService.discardRemoved(
            [{ avatar: kept, link: "https://example.com/dropped.jpg" }],
            [{ avatar: kept }],
        );

        expect(removed).toBe(0);
        expect(mocks.storage.destroy).not.toHaveBeenCalled();
    });
});
