import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
    const uploadStream = vi.fn();
    const destroy = vi.fn();
    const resources = vi.fn();
    const rename = vi.fn();
    const resource = vi.fn();
    const ping = vi.fn();
    const config = vi.fn();
    const privateDownload = vi.fn(
        (publicId: string, format: string, options: { expires_at?: number }) =>
            `https://api.cloudinary.com/v1_1/test-cloud/raw/download?public_id=${encodeURIComponent(publicId)}&format=${format}&expires_at=${options.expires_at ?? 0}&signature=test`,
    );
    return { uploadStream, destroy, resources, rename, resource, ping, config, privateDownload };
});

vi.mock("cloudinary", () => ({
    v2: {
        config: mocks.config,
        uploader: {
            upload_stream: mocks.uploadStream,
            destroy: mocks.destroy,
            rename: mocks.rename,
        },
        api: { resources: mocks.resources, resource: mocks.resource, ping: mocks.ping },
        utils: { private_download_url: mocks.privateDownload },
    },
}));

const envVars: Readonly<Record<string, string>> = {
    CLOUDINARY_CLOUD_NAME: "test-cloud",
    CLOUDINARY_API_KEY: "test-key",
    CLOUDINARY_API_SECRET: "test-secret",
    CLOUDINARY_FOLDER: "scopewise",
};

const loadStorage = async () => {
    vi.resetModules();
    const [{ CloudinaryStorage }, errors] = await Promise.all([
        import("@shared/media/cloudinary.storage.js"),
        import("@shared/errors/app.error.js"),
    ]);
    return { storage: new CloudinaryStorage(), errors };
};

const uploadResult = {
    public_id: "scopewise/avatars/user-1",
    secure_url:
        "https://res.cloudinary.com/test-cloud/image/upload/v1/scopewise/avatars/user-1.png",
    resource_type: "image",
    format: "png",
    bytes: 1_024,
    width: 64,
    height: 64,
};

beforeEach(() => {
    vi.clearAllMocks();
    for (const [key, value] of Object.entries(envVars)) vi.stubEnv(key, value);

    mocks.uploadStream.mockImplementation(
        (_options: unknown, callback: (err: Error | null, result: unknown) => void) => {
            callback(null, uploadResult);
            return { end: vi.fn(), once: vi.fn(), destroy: vi.fn() };
        },
    );
    mocks.destroy.mockResolvedValue({ result: "ok" });
    mocks.rename.mockResolvedValue({ public_id: "scopewise/market-files/legacy.pdf" });
    mocks.resource.mockResolvedValue({ public_id: "scopewise/market-files/legacy.pdf" });
    mocks.ping.mockResolvedValue({ status: "ok" });
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("CloudinaryStorage without credentials", () => {
    beforeEach(() => {
        for (const key of Object.keys(envVars)) delete process.env[key];
    });

    it("reports itself as unconfigured", async () => {
        const { storage } = await loadStorage();

        expect(storage.isConfigured()).toBe(false);
        await expect(storage.healthCheck()).rejects.toBeInstanceOf(
            (await import("@shared/errors/app.error.js")).ServiceUnavailableError,
        );
    });

    it("refuses uploads with a 503", async () => {
        const { storage, errors } = await loadStorage();

        await expect(
            storage.upload({ bytes: Buffer.from("x"), scope: "avatars" }),
        ).rejects.toBeInstanceOf(errors.ServiceUnavailableError);
    });
});

describe("CloudinaryStorage health check", () => {
    it("health-checks configured storage with the lightweight ping endpoint", async () => {
        const { storage } = await loadStorage();

        await expect(storage.healthCheck()).resolves.toBeUndefined();
        expect(mocks.ping).toHaveBeenCalledWith(expect.objectContaining({ timeout: 2000 }));
    });

    it("rejects a failed storage health check", async () => {
        mocks.ping.mockRejectedValueOnce(new Error("cloudinary unavailable"));
        const { storage } = await loadStorage();

        await expect(storage.healthCheck()).rejects.toThrow(/cloudinary unavailable/);
    });

    it("rejects an unexpected storage ping answer", async () => {
        mocks.ping.mockResolvedValueOnce({ status: "error" });
        const { storage } = await loadStorage();

        await expect(storage.healthCheck()).rejects.toThrow(/unexpected answer/);
    });
});

describe("CloudinaryStorage upload", () => {
    it("streams the buffer into the scoped folder", async () => {
        const { storage } = await loadStorage();

        const result = await storage.upload({
            bytes: Buffer.from("bytes"),
            scope: "avatars",
            filename: "user.png",
        });

        expect(mocks.uploadStream).toHaveBeenCalledWith(
            expect.objectContaining({
                folder: "scopewise/avatars",
                resource_type: "auto",
                overwrite: false,
                invalidate: true,
                display_name: "user.png",
            }),
            expect.any(Function),
        );
        expect(result).toMatchObject({
            publicId: "scopewise/avatars/user-1",
            resourceType: "image",
            bytes: 1_024,
            width: 64,
            height: 64,
        });
    });

    it("stores a confidential file as private and signs a short-lived link to it", async () => {
        const { storage } = await loadStorage();

        const result = await storage.upload({
            bytes: Buffer.from("%PDF-1.4"),
            scope: "market-files",
            filename: "notes.pdf",
            deliveryType: "private",
        });
        expect(mocks.uploadStream).toHaveBeenCalledWith(
            expect.objectContaining({ folder: "scopewise/market-files", type: "private" }),
            expect.any(Function),
        );
        expect(result.deliveryType).toBe("private");

        const before = Math.floor(Date.now() / 1000);
        const link = storage.signedDownloadUrl({
            publicId: "scopewise/market-files/notes.pdf",
            resourceType: "raw",
            format: "pdf",
            deliveryType: "private",
            ttlSeconds: 300,
        });
        // Raw assets keep the extension in the public id; the download endpoint wants id and format apart.
        expect(mocks.privateDownload).toHaveBeenCalledWith(
            "scopewise/market-files/notes",
            "pdf",
            expect.objectContaining({
                resource_type: "raw",
                type: "private",
                expires_at: expect.any(Number),
            }),
        );
        const expiresAt = mocks.privateDownload.mock.calls.at(-1)?.[2]?.expires_at ?? 0;
        expect(expiresAt).toBeGreaterThanOrEqual(before + 300);
        expect(expiresAt).toBeLessThanOrEqual(before + 302);
        expect(link.url).toContain("expires_at=");
        expect(Date.parse(link.expiresAt)).toBe(expiresAt * 1000);
    });

    it("rejects an empty buffer before calling the API", async () => {
        const { storage, errors } = await loadStorage();

        await expect(
            storage.upload({ bytes: Buffer.alloc(0), scope: "avatars" }),
        ).rejects.toBeInstanceOf(errors.BadRequestError);
        expect(mocks.uploadStream).not.toHaveBeenCalled();
    });

    it("wraps a failed upload in a service error", async () => {
        mocks.uploadStream.mockImplementation(
            (_options: unknown, callback: (err: Error | null, result: unknown) => void) => {
                callback(new Error("quota exceeded"), null);
                return { end: vi.fn(), once: vi.fn(), destroy: vi.fn() };
            },
        );
        const { storage, errors } = await loadStorage();

        await expect(
            storage.upload({ bytes: Buffer.from("x"), scope: "avatars" }),
        ).rejects.toBeInstanceOf(errors.ServiceUnavailableError);
    });

    it("bounds a hung upload stream with a timeout and destroys it", async () => {
        vi.useFakeTimers();
        const destroy = vi.fn();
        mocks.uploadStream.mockImplementation(() => ({
            end: vi.fn(),
            once: vi.fn(),
            destroy,
        }));
        const { storage, errors } = await loadStorage();

        const pending = storage.upload({ bytes: Buffer.from("x"), scope: "avatars" });
        const assertion = expect(pending).rejects.toBeInstanceOf(errors.ServiceUnavailableError);
        await vi.advanceTimersByTimeAsync(60_000);
        await assertion;
        expect(destroy).toHaveBeenCalled();
    });

    it("rejects when the upload stream emits an error without calling the callback", async () => {
        let emitError: ((cause: Error) => void) | undefined;
        mocks.uploadStream.mockImplementation(() => ({
            end: vi.fn(),
            once: (event: string, listener: (cause: Error) => void) => {
                if (event === "error") emitError = listener;
                return undefined;
            },
            destroy: vi.fn(),
        }));
        const { storage, errors } = await loadStorage();

        const pending = storage.upload({ bytes: Buffer.from("x"), scope: "avatars" });
        emitError!(new Error("socket hang up"));
        await expect(pending).rejects.toBeInstanceOf(errors.ServiceUnavailableError);
    });
});

describe("CloudinaryStorage destroy", () => {
    it("refuses ids outside the configured folder without calling the API", async () => {
        const { storage, errors } = await loadStorage();

        await expect(storage.destroy("chatga-trails/tours/photo")).rejects.toBeInstanceOf(
            errors.BadRequestError,
        );
        expect(mocks.destroy).not.toHaveBeenCalled();
    });

    it("deletes an owned asset and invalidates the CDN", async () => {
        const { storage } = await loadStorage();

        await expect(storage.destroy("scopewise/avatars/user-1")).resolves.toBe(true);
        expect(mocks.destroy).toHaveBeenCalledWith("scopewise/avatars/user-1", {
            invalidate: true,
        });
    });

    it("treats an already-absent asset as success", async () => {
        mocks.destroy.mockResolvedValue({ result: "not found" });
        const { storage } = await loadStorage();

        await expect(storage.destroy("scopewise/avatars/user-1")).resolves.toBe(false);
    });

    it("retries a transient failure", async () => {
        mocks.destroy.mockRejectedValueOnce(new Error("socket hang up")).mockResolvedValue({
            result: "ok",
        });
        const { storage } = await loadStorage();

        await expect(storage.destroy("scopewise/avatars/user-1")).resolves.toBe(true);
        expect(mocks.destroy).toHaveBeenCalledTimes(2);
    });

    it("throws after every attempt fails", async () => {
        mocks.destroy.mockRejectedValue(new Error("down"));
        const { storage, errors } = await loadStorage();

        await expect(storage.destroy("scopewise/avatars/user-1")).rejects.toBeInstanceOf(
            errors.ServiceUnavailableError,
        );
        expect(mocks.destroy).toHaveBeenCalledTimes(3);
    });
});

describe("CloudinaryStorage list", () => {
    it("maps rows and scopes under the root folder", async () => {
        mocks.resources.mockResolvedValue({
            resources: [
                {
                    ...uploadResult,
                    public_id: "scopewise/documents/report.pdf",
                    resource_type: "raw",
                },
                { ...uploadResult, public_id: "scopewise/loose-file" },
            ],
            next_cursor: "cursor-2",
        });
        const { storage } = await loadStorage();

        const page = await storage.list({ scope: "documents", limit: 10 });

        expect(mocks.resources).toHaveBeenCalledWith(
            expect.objectContaining({
                prefix: "scopewise/documents/",
                max_results: 10,
                direction: "desc",
            }),
        );
        expect(page.nextCursor).toBe("cursor-2");
        expect(page.items[0]).toMatchObject({
            publicId: "scopewise/documents/report.pdf",
            scope: "documents",
        });
        expect(page.items[1]?.scope).toBe("general");
    });
});

describe("CloudinaryStorage makePrivate (X-FILE-02 follow-up)", () => {
    it("moves an uploaded asset to private without changing its public id", async () => {
        const { storage } = await loadStorage();

        await expect(
            storage.makePrivate({
                publicId: "scopewise/market-files/legacy.pdf",
                resourceType: "raw",
            }),
        ).resolves.toBe("converted");
        expect(mocks.rename).toHaveBeenCalledWith(
            "scopewise/market-files/legacy.pdf",
            "scopewise/market-files/legacy.pdf",
            {
                resource_type: "raw",
                type: "upload",
                to_type: "private",
                invalidate: true,
                overwrite: false,
            },
        );
    });

    it("treats an asset already private in Cloudinary as converted for a rerun", async () => {
        mocks.rename.mockRejectedValue(new Error("already exists"));
        mocks.resource.mockResolvedValue({ public_id: "scopewise/market-files/legacy.pdf" });
        const { storage } = await loadStorage();

        await expect(
            storage.makePrivate({
                publicId: "scopewise/market-files/legacy.pdf",
                resourceType: "raw",
            }),
        ).resolves.toBe("already_private");
        expect(mocks.resource).toHaveBeenCalledWith("scopewise/market-files/legacy.pdf", {
            resource_type: "raw",
            type: "private",
        });
    });

    it("fails with 503 when the rename fails and the asset is not private", async () => {
        mocks.rename.mockRejectedValue(new Error("boom"));
        mocks.resource.mockRejectedValue(new Error("not found"));
        const { storage, errors } = await loadStorage();

        await expect(
            storage.makePrivate({
                publicId: "scopewise/market-files/legacy.pdf",
                resourceType: "raw",
            }),
        ).rejects.toBeInstanceOf(errors.ServiceUnavailableError);
    });

    it("refuses ids outside the folder before calling the API", async () => {
        const { storage, errors } = await loadStorage();

        await expect(
            storage.makePrivate({ publicId: "other-cloud/file.pdf", resourceType: "raw" }),
        ).rejects.toBeInstanceOf(errors.BadRequestError);
        expect(mocks.rename).not.toHaveBeenCalled();
        expect(mocks.resource).not.toHaveBeenCalled();
    });
});
