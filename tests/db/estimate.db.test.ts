import { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { LibraryFeatureModel } from "@modules/library/models/library-feature.model.js";
import { LibraryVersionModel } from "@modules/library/models/library-version.model.js";
import { libraryService } from "@modules/library/services/library.service.js";
import { estimateService } from "@modules/estimate/services/estimate.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Estimate preview against a real database (M9-T05).
 *
 * The parity suite proves the maths; this proves the **wiring**: the preview reads a published library version,
 * refuses a feature that is not in it, ignores a draft, and never returns a price while N-RATE-01 is open.
 */

let cleanup: () => Promise<void>;
const actor = new Types.ObjectId().toString();

beforeAll(async () => {
    cleanup = await connectIsolatedDb("estimate");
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
    await Promise.all([
        LibraryFeatureModel.deleteMany({}).exec(),
        LibraryVersionModel.deleteMany({}).exec(),
    ]);
});

const seedLibrary = async () => {
    await libraryService.createFeature(actor, {
        key: "base",
        name: "Accounts, admin panel & setup",
        category: "Core",
        subcategory: "Accounts",
        hours: { optimistic: 60, mostLikely: 90, pessimistic: 140 },
        mvp: true,
    });
    await libraryService.createFeature(actor, {
        key: "market",
        name: "Listings, search & orders",
        category: "Marketplace",
        subcategory: "Orders",
        // Inside the library's 200-hour ceiling (RQ-19); the prototype's 260-hour feature could not be stored.
        hours: { optimistic: 110, mostLikely: 150, pessimistic: 190 },
        mvp: true,
    });
};

describe("estimate preview (M9-T05)", () => {
    it("refuses to estimate before anything is published", async () => {
        await seedLibrary();
        await expect(
            estimateService.preview({ featureKeys: ["base"] }, actor),
        ).rejects.toMatchObject({
            name: "PreconditionFailedError",
        });
    });

    it("estimates from the published library version, with the version number attached", async () => {
        await seedLibrary();
        const published = await libraryService.publish(actor, {});

        const result = await estimateService.preview(
            {
                featureKeys: ["base", "market"],
                mvpKeys: ["base"],
                answers: { type: "market", pay: "yes", integ: "known" },
            },
            actor,
        );

        expect(result.libraryVersion).toBe(published.version);
        // (60 + 4×90 + 140)/6 = 93.333… for base, (110 + 4×150 + 190)/6 = 150 for market.
        expect(result.full.expectedHours).toBeCloseTo(243.33333333333334, 6);
        expect(result.mvp.expectedHours).toBeCloseTo(93.33333333333333, 6);
        expect(result.confidence.level).toBe("high");
        expect(result.confidence.gate).toBe("range");
        expect(result.roles.map((role) => role.name)).toEqual([
            "UI / UX",
            "Frontend",
            "Backend",
            "QA",
            "PM / BA",
        ]);
    });

    it("ignores a draft edit until it is published", async () => {
        await seedLibrary();
        await libraryService.publish(actor, {});
        const draft = await libraryService.snapshot();
        await libraryService.updateFeature("base", actor, {
            version: draft.draft.features.find((feature) => feature.key === "base")!.version,
            hours: { optimistic: 100, mostLikely: 150, pessimistic: 200 },
        });

        const before = await estimateService.preview({ featureKeys: ["base"] }, actor);
        expect(before.full.expectedHours).toBeCloseTo((60 + 4 * 90 + 140) / 6, 6);

        await libraryService.publish(actor, {});
        const after = await estimateService.preview({ featureKeys: ["base"] }, actor);
        expect(after.full.expectedHours).toBeCloseTo((100 + 4 * 150 + 200) / 6, 6);
        expect(after.libraryVersion).toBe(2);
    });

    it("names a feature that is not in the published library instead of guessing its hours", async () => {
        await seedLibrary();
        await libraryService.publish(actor, {});

        await expect(
            estimateService.preview({ featureKeys: ["base", "not-a-feature"] }, actor),
        ).rejects.toMatchObject({ name: "ValidationError" });
    });

    it("says why there is no price when no rate card is published", async () => {
        await seedLibrary();
        await libraryService.publish(actor, {});

        const result = await estimateService.preview({ featureKeys: ["base"] }, actor);

        expect(result.price).toBeNull();
        expect(result.priceBlocked?.row).toBe("rate-card");
        expect(result.priceBlocked?.reason).toMatch(/No rate card/);
    });
});
