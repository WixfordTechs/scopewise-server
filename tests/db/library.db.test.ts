import { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { LibraryFeatureModel } from "@modules/library/models/library-feature.model.js";
import { LibraryVersionModel } from "@modules/library/models/library-version.model.js";
import { libraryService } from "@modules/library/services/library.service.js";
import type { CreateLibraryFeatureInput } from "@modules/library/library.schemas.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * The Feature Library (M9-T03).
 *
 * The tests are shaped around the two promises the milestone makes: **draft edits never reach an estimate**, and
 * **a published version can never change**. A third, quieter promise is tested too — the library starts empty,
 * because X-FIN-04 says the prototype's hours and rates must not seed production.
 */

let cleanup: () => Promise<void>;
const actor = new Types.ObjectId().toString();

beforeAll(async () => {
    cleanup = await connectIsolatedDb("library");
    await Promise.all([
        AuditEventModel.init(),
        LibraryFeatureModel.init(),
        LibraryVersionModel.init(),
    ]);
});

afterAll(async () => {
    await cleanup();
});

beforeEach(async () => {
    // Audit events are append-only by design, so this suite clears only the library itself and filters the
    // audit reads by the events it expects.
    await Promise.all([
        LibraryFeatureModel.deleteMany({}).exec(),
        LibraryVersionModel.deleteMany({}).exec(),
    ]);
});

const feature = (
    overrides: Partial<CreateLibraryFeatureInput> = {},
): CreateLibraryFeatureInput => ({
    key: "invoice-export",
    name: "Invoice export",
    category: "Finance",
    subcategory: "Billing",
    hours: { optimistic: 8, mostLikely: 16, pessimistic: 32 },
    ...overrides,
});

describe("feature library (M9-T03)", () => {
    it("starts empty rather than seeded with prototype hours", async () => {
        const snapshot = await libraryService.snapshot();

        expect(snapshot.draft.features).toEqual([]);
        expect(snapshot.published).toBeNull();
        expect(snapshot.draft.hasUnpublishedChanges).toBe(true);
        expect(await libraryService.publishedFeatures()).toBeNull();
    });

    it("keeps a draft invisible to the estimation engine until it is published", async () => {
        await libraryService.createFeature(actor, feature());
        expect(await libraryService.publishedFeatures()).toBeNull();

        const published = await libraryService.publish(actor, { note: "First library" });
        expect(published.version).toBe(1);
        expect(published.itemCount).toBe(1);

        const live = await libraryService.publishedFeatures();
        expect(live?.version).toBe(1);
        expect(live?.features[0]?.key).toBe("invoice-export");
    });

    it("freezes a published version when the draft changes afterwards", async () => {
        await libraryService.createFeature(actor, feature());
        const published = await libraryService.publish(actor, {});

        const draft = await libraryService.snapshot();
        await libraryService.updateFeature("invoice-export", actor, {
            version: draft.draft.features[0]!.version,
            hours: { optimistic: 40, mostLikely: 60, pessimistic: 90 },
        });

        const frozen = await libraryService.version(published.version);
        expect(frozen.features[0]?.hours).toEqual({
            optimistic: 8,
            mostLikely: 16,
            pessimistic: 32,
        });

        const after = await libraryService.snapshot();
        expect(after.published?.version).toBe(1);
        expect(after.draft.hasUnpublishedChanges).toBe(true);
        expect(after.draft.features[0]?.hours.mostLikely).toBe(60);
    });

    it("numbers publishes in order and makes each one readable by number", async () => {
        await libraryService.createFeature(actor, feature());
        const first = await libraryService.publish(actor, {});
        const second = await libraryService.publish(actor, { note: "No changes, still a version" });

        expect([first.version, second.version]).toEqual([1, 2]);
        const history = await libraryService.versions({ limit: 20 });
        expect(history.items.map((entry) => entry.version)).toEqual([2, 1]);
        // Publishing an unchanged draft gives a new version: a version is a moment, not a diff.
        expect(second.checksum).toBe(first.checksum);
    });

    it("refuses to publish an empty draft", async () => {
        await expect(libraryService.publish(actor, {})).rejects.toMatchObject({
            name: "ValidationError",
        });
    });

    it("refuses a duplicate key and a stale edit", async () => {
        await libraryService.createFeature(actor, feature());
        await expect(libraryService.createFeature(actor, feature())).rejects.toMatchObject({
            httpStatus: 409,
        });

        await expect(
            libraryService.updateFeature("invoice-export", actor, { version: 99, name: "Renamed" }),
        ).rejects.toMatchObject({ httpStatus: 409 });
    });

    it("removes a draft feature without touching a published version", async () => {
        await libraryService.createFeature(actor, feature());
        const published = await libraryService.publish(actor, {});

        const draft = await libraryService.snapshot();
        await libraryService.removeFeature(
            "invoice-export",
            actor,
            draft.draft.features[0]!.version,
        );

        expect((await libraryService.snapshot()).draft.features).toEqual([]);
        expect((await libraryService.version(published.version)).features).toHaveLength(1);
        await expect(
            libraryService.removeFeature("invoice-export", actor, 1),
        ).rejects.toMatchObject({ httpStatus: 404 });
    });

    it("audits every draft edit and every publish, with allow-listed metadata only", async () => {
        // Audit is append-only, so this test reads only the events it caused.
        const startedAt = new Date();
        await libraryService.createFeature(actor, feature());
        const draft = await libraryService.snapshot();
        await libraryService.updateFeature("invoice-export", actor, {
            version: draft.draft.features[0]!.version,
            mvp: true,
        });
        const published = await libraryService.publish(actor, { note: "Ship it" });

        const events = await AuditEventModel.find({
            event: { $regex: /^library\./ },
            createdAt: { $gte: startedAt },
        })
            .sort({ createdAt: 1 })
            .exec();
        expect(events.map((event) => event.event)).toEqual([
            "library.feature_created",
            "library.feature_updated",
            "library.published",
        ]);

        const publishedEvent = events[2];
        expect(publishedEvent?.metadata).toMatchObject({
            version: published.version,
            itemCount: 1,
        });
        expect(publishedEvent?.targetType).toBe("library");
    });

    it("stores aliases on the draft and freezes them in a published version", async () => {
        await libraryService.createFeature(actor, feature({ aliases: ["invoice pdf", "বিল"] }));
        const published = await libraryService.publish(actor, {});

        const draft = await libraryService.snapshot();
        await libraryService.updateFeature("invoice-export", actor, {
            version: draft.draft.features[0]!.version,
            aliases: ["bill download"],
        });

        const frozen = await libraryService.version(published.version);
        expect(frozen.features[0]?.aliases).toEqual(["invoice pdf", "বিল"]);
        expect((await libraryService.snapshot()).draft.features[0]?.aliases).toEqual([
            "bill download",
        ]);
    });

    it("keeps the checksum of a feature with no aliases unchanged, so older versions still compare equal", async () => {
        await libraryService.createFeature(actor, feature());
        const first = await libraryService.publish(actor, {});
        const snapshot = await libraryService.snapshot();
        expect(snapshot.draft.checksum).toBe(first.checksum);
        expect(snapshot.draft.hasUnpublishedChanges).toBe(false);
    });

    it("maps text onto the published library only, and audits counts without the text", async () => {
        await libraryService.createFeature(actor, feature({ aliases: ["invoice pdf"] }));
        await expect(libraryService.mapBrief(actor, "invoice export")).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
        });

        const published = await libraryService.publish(actor, {});
        // A draft edit after publishing must not change what maps.
        const draft = await libraryService.snapshot();
        await libraryService.updateFeature("invoice-export", actor, {
            version: draft.draft.features[0]!.version,
            aliases: ["something else"],
        });

        const mapped = await libraryService.mapBrief(actor, "I need an invoice pdf please");
        expect(mapped).toMatchObject({ libraryVersion: published.version, strong: 1, weak: 0 });
        expect(mapped.matches[0]).toMatchObject({ key: "invoice-export", via: "alias" });

        const event = await AuditEventModel.findOne({ event: "library.mapped" })
            .sort({ _id: -1 })
            .lean();
        expect(event?.metadata).toMatchObject({ libraryVersion: published.version, strong: 1 });
        expect(JSON.stringify(event?.metadata)).not.toMatch(/invoice pdf/);
    });
});
