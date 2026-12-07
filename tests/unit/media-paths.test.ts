import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loadPaths = async () => {
    vi.resetModules();
    return import("@shared/media/media-paths.js");
};

beforeEach(() => {
    vi.stubEnv("CLOUDINARY_CLOUD_NAME", "demo-cloud");
    vi.stubEnv("CLOUDINARY_API_KEY", "test-key");
    vi.stubEnv("CLOUDINARY_API_SECRET", "test-secret");
    vi.stubEnv("CLOUDINARY_FOLDER", "scopewise");
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("publicIdFromUrl", () => {
    it("extracts the id from a delivery URL", async () => {
        const { publicIdFromUrl } = await loadPaths();

        expect(
            publicIdFromUrl(
                "https://res.cloudinary.com/demo-cloud/image/upload/v1712/scopewise/avatars/user-1.jpg",
            ),
        ).toBe("scopewise/avatars/user-1");
    });

    it("ignores transformations before the version segment", async () => {
        const { publicIdFromUrl } = await loadPaths();

        expect(
            publicIdFromUrl(
                "https://res.cloudinary.com/demo-cloud/image/upload/c_fill,w_400,q_auto/v1712/scopewise/avatars/user-2.webp",
            ),
        ).toBe("scopewise/avatars/user-2");
    });

    it("strips transformations when there is no version segment", async () => {
        const { publicIdFromUrl } = await loadPaths();

        expect(
            publicIdFromUrl(
                "https://res.cloudinary.com/demo-cloud/image/upload/f_auto/scopewise/avatars/user-3.png",
            ),
        ).toBe("scopewise/avatars/user-3");
    });

    it("keeps the extension for raw files", async () => {
        const { publicIdFromUrl } = await loadPaths();

        expect(
            publicIdFromUrl(
                "https://res.cloudinary.com/demo-cloud/raw/upload/v1/scopewise/documents/report.pdf",
            ),
        ).toBe("scopewise/documents/report.pdf");
    });

    it("rejects URLs from another host", async () => {
        const { publicIdFromUrl } = await loadPaths();

        expect(
            publicIdFromUrl("https://example.com/demo-cloud/image/upload/scopewise/a.jpg"),
        ).toBeNull();
    });

    it("rejects another cloud on Cloudinary", async () => {
        const { publicIdFromUrl } = await loadPaths();

        expect(
            publicIdFromUrl(
                "https://res.cloudinary.com/other-cloud/image/upload/v1/scopewise/a.jpg",
            ),
        ).toBeNull();
    });

    it("rejects files outside the configured folder", async () => {
        const { publicIdFromUrl } = await loadPaths();

        expect(
            publicIdFromUrl(
                "https://res.cloudinary.com/demo-cloud/image/upload/v1/chatga-trails/a.jpg",
            ),
        ).toBeNull();
    });

    it("returns null for strings that are not URLs", async () => {
        const { publicIdFromUrl } = await loadPaths();

        expect(publicIdFromUrl("not a url")).toBeNull();
        expect(publicIdFromUrl("")).toBeNull();
    });
});

describe("isOwnedPublicId", () => {
    it("accepts ids under the configured folder", async () => {
        const { isOwnedPublicId } = await loadPaths();

        expect(isOwnedPublicId("scopewise/avatars/user-1")).toBe(true);
        expect(isOwnedPublicId("scopewise/documents/2026/report.pdf")).toBe(true);
    });

    it("rejects prefixes that only look similar", async () => {
        const { isOwnedPublicId } = await loadPaths();

        expect(isOwnedPublicId("scopewiseevil/avatars/user-1")).toBe(false);
        expect(isOwnedPublicId("chatga-trails/tours/a")).toBe(false);
    });

    it("rejects traversal and absolute ids", async () => {
        const { isOwnedPublicId } = await loadPaths();

        expect(isOwnedPublicId("../scopewise/avatars/user-1")).toBe(false);
        expect(isOwnedPublicId("/scopewise/avatars/user-1")).toBe(false);
        expect(isOwnedPublicId("")).toBe(false);
    });
});

describe("uploadedUrls", () => {
    it("collects owned URLs from nested documents", async () => {
        const { uploadedUrls } = await loadPaths();
        const own = "https://res.cloudinary.com/demo-cloud/image/upload/v1/scopewise/a.jpg";
        const foreign = "https://example.com/a.jpg";

        const urls = uploadedUrls([
            { avatar: own, gallery: [{ src: own }, { src: foreign }] },
            "https://res.cloudinary.com/demo-cloud/image/upload/v1/chatga-trails/b.jpg",
            null,
        ]);

        expect([...urls]).toEqual([own]);
    });
});
