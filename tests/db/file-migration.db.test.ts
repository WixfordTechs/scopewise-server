import { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AttachmentModel } from "@modules/media/models/attachment.model.js";
import { MediaModel } from "@modules/media/models/media.model.js";
import {
    LegacyPublicFileMigration,
    type LegacyConversionOutcome,
} from "@modules/media/services/legacy-public-migration.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Legacy public project files are converted to Cloudinary private without changing their public id
 * (X-FILE-02 follow-up). Dry run changes nothing; apply updates Cloudinary and both rows; reruns are idempotent;
 * one failed asset does not stop the others; quarantined and deleted rows are left alone.
 */
let cleanup: () => Promise<void>;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("filemigration");
    await Promise.all([AttachmentModel.init(), MediaModel.init()]);
});

afterAll(async () => {
    await cleanup();
});

beforeEach(async () => {
    await Promise.all([AttachmentModel.deleteMany({}).exec(), MediaModel.deleteMany({}).exec()]);
});

const owner = new Types.ObjectId();

const mediaRow = (publicId: string, deliveryType: "upload" | "private") =>
    MediaModel.create({
        publicId,
        url: `https://res.cloudinary.com/test/raw/${deliveryType}/v1/${publicId}`,
        scope: "market-files",
        resourceType: "raw",
        deliveryType,
        format: "pdf",
        bytes: 100,
        width: 0,
        height: 0,
        status: "active",
        ownerId: owner,
    });

const legacyAttachment = async (publicId: string, overrides: Record<string, unknown> = {}) => {
    const doc = await AttachmentModel.create({
        mediaId: new Types.ObjectId(),
        publicId,
        url: `https://res.cloudinary.com/test/raw/upload/v1/${publicId}`,
        storageType: "raw",
        format: "pdf",
        deliveryType: "upload",
        filename: `${publicId.split("/").pop()}`,
        contentType: "application/pdf",
        bytes: 100,
        ownerId: owner,
        resourceType: null,
        resourceId: null,
        scan: "clean",
        deletedAt: null,
        ...overrides,
    });
    return doc._id.toString();
};

const storageFor = (outcomes: Record<string, LegacyConversionOutcome | Error>) => {
    const calls: { publicId: string; resourceType: string }[] = [];
    const storage = {
        makePrivate: vi.fn(async (input: { publicId: string; resourceType: string }) => {
            calls.push(input);
            const outcome = outcomes[input.publicId];
            if (outcome instanceof Error) throw outcome;
            return outcome ?? "converted";
        }),
    };
    return { storage, calls };
};

describe("legacy public file migration (X-FILE-02 follow-up)", () => {
    it("dry-runs without touching Cloudinary or the rows, then converts and is idempotent", async () => {
        await mediaRow("scopewise/market-files/a.pdf", "upload");
        const legacyId = await legacyAttachment("scopewise/market-files/a.pdf");

        // A raw insert without a deliveryType field simulates the oldest rows (the schema now defaults to private).
        await mediaRow("scopewise/market-files/b.pdf", "upload");
        await AttachmentModel.collection.insertOne({
            mediaId: new Types.ObjectId(),
            publicId: "scopewise/market-files/b.pdf",
            url: "https://res.cloudinary.com/test/raw/upload/v1/scopewise/market-files/b.pdf",
            storageType: "raw",
            format: "pdf",
            filename: "b.pdf",
            contentType: "application/pdf",
            bytes: 100,
            ownerId: owner,
            resourceType: null,
            resourceId: null,
            scan: "clean",
            deletedAt: null,
            createdAt: new Date(),
        });
        // Already private, quarantined and deleted rows must never be picked up.
        await legacyAttachment("scopewise/market-files/private.pdf", { deliveryType: "private" });
        await legacyAttachment("scopewise/market-files/quarantined.pdf", {
            scan: "quarantined",
            publicId: null,
        });
        await legacyAttachment("scopewise/market-files/deleted.pdf", {
            deletedAt: new Date(),
        });

        const { storage, calls } = storageFor({
            "scopewise/market-files/a.pdf": "converted",
            "scopewise/market-files/b.pdf": "already_private",
        });
        const migration = new LegacyPublicFileMigration(storage);

        const dry = await migration.run();
        expect(dry).toMatchObject({
            dryRun: true,
            scanned: 2,
            converted: 0,
            failed: 0,
            limitReached: false,
        });
        expect(dry.candidates.map((c) => c.publicId).sort()).toEqual([
            "scopewise/market-files/a.pdf",
            "scopewise/market-files/b.pdf",
        ]);
        expect(calls).toHaveLength(0);
        expect((await AttachmentModel.findById(legacyId))?.deliveryType).toBe("upload");

        const applied = await migration.run({ apply: true });
        expect(applied).toMatchObject({
            dryRun: false,
            scanned: 2,
            converted: 1,
            alreadyPrivate: 1,
            failed: 0,
        });
        expect(calls).toHaveLength(2);
        expect((await AttachmentModel.findById(legacyId))?.deliveryType).toBe("private");
        const rows = await AttachmentModel.find({
            publicId: { $in: ["scopewise/market-files/a.pdf", "scopewise/market-files/b.pdf"] },
        })
            .select({ deliveryType: 1 })
            .lean();
        expect(rows).toHaveLength(2);
        expect(rows.every((row) => row.deliveryType === "private")).toBe(true);
        const media = await MediaModel.find({
            publicId: { $in: ["scopewise/market-files/a.pdf", "scopewise/market-files/b.pdf"] },
        })
            .select({ deliveryType: 1 })
            .lean();
        expect(media).toHaveLength(2);
        expect(media.every((row) => row.deliveryType === "private")).toBe(true);

        // Second run: nothing left to convert; storage is not called again.
        calls.length = 0;
        const again = await migration.run({ apply: true });
        expect(again).toMatchObject({ scanned: 0, converted: 0, alreadyPrivate: 0, failed: 0 });
        expect(calls).toHaveLength(0);
    });

    it("keeps going when one asset fails, reports it, and leaves only that row untouched", async () => {
        const badId = await legacyAttachment("scopewise/market-files/bad.pdf");
        const goodId = await legacyAttachment("scopewise/market-files/good.pdf");
        const { storage } = storageFor({
            "scopewise/market-files/bad.pdf": new Error("cloudinary unavailable"),
            "scopewise/market-files/good.pdf": "converted",
        });
        const result = await new LegacyPublicFileMigration(storage).run({ apply: true });
        expect(result).toMatchObject({ scanned: 2, converted: 1, failed: 1 });
        expect(result.failures).toEqual([
            { publicId: "scopewise/market-files/bad.pdf", reason: "cloudinary unavailable" },
        ]);
        expect((await AttachmentModel.findById(badId))?.deliveryType).toBe("upload");
        expect((await AttachmentModel.findById(goodId))?.deliveryType).toBe("private");
    });

    it("caps one pass with limit and says more rows matched", async () => {
        await legacyAttachment("scopewise/market-files/one.pdf");
        await legacyAttachment("scopewise/market-files/two.pdf");
        const { storage } = storageFor({});
        const dry = await new LegacyPublicFileMigration(storage).run({ limit: 1 });
        expect(dry.scanned).toBe(1);
        expect(dry.limitReached).toBe(true);
    });
});
