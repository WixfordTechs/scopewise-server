import { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { BriefScopeModel } from "@modules/scope/models/brief-scope.model.js";
import { ScopePackModel } from "@modules/scope/models/scope-pack.model.js";
import { EstimateSnapshotModel } from "@modules/estimate/models/estimate-snapshot.model.js";
import { LibraryFeatureModel } from "@modules/library/models/library-feature.model.js";
import { LibraryVersionModel } from "@modules/library/models/library-version.model.js";
import { RateCardDraftModel } from "@modules/rates/models/rate-card-draft.model.js";
import { RateCardVersionModel } from "@modules/rates/models/rate-card-version.model.js";
import { briefService } from "@modules/brief/services/brief.service.js";
import { scopeService } from "@modules/scope/services/scope.service.js";
import { scopePackService } from "@modules/scope/services/scope-pack.service.js";
import { estimateSnapshotService } from "@modules/estimate/services/estimate-snapshot.service.js";
import { libraryService } from "@modules/library/services/library.service.js";
import { rateCardService } from "@modules/rates/services/rate-card.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Immutable estimate snapshots (M9-T11).
 *
 * Tested promises: a snapshot needs a locked Scope Pack and a published library with hours for every feature in
 * the pack (honest "estimate not ready", never a zero price); a stored snapshot is immutable and pinned to the pack
 * version, library version and coefficients; re-issuing with nothing changed is refused while valid and allowed
 * after expiry as a new version; only the `range` gate shows numbers (N-AI-01); price is always null; history,
 * ownership, audit and the draft-brief cascade.
 */

let cleanup: () => Promise<void>;
const actor = new Types.ObjectId().toString();
const owner = (): string => new Types.ObjectId().toString();
const good = "I need a marketplace where sellers list items and buyers pay by card.";

const seedLibrary = async () => {
    const features = [
        { key: "base", name: "Accounts and admin", optimistic: 10, likely: 20, pessimistic: 35 },
        {
            key: "market",
            name: "Marketplace listings",
            optimistic: 20,
            likely: 40,
            pessimistic: 70,
        },
        { key: "pay", name: "Online payments", optimistic: 10, likely: 20, pessimistic: 40 },
        { key: "seller", name: "Seller accounts", optimistic: 15, likely: 25, pessimistic: 40 },
        {
            key: "integUnknown",
            name: "Unknown API integration",
            optimistic: 10,
            likely: 20,
            pessimistic: 40,
        },
        { key: "social", name: "Social sign-in", optimistic: 5, likely: 10, pessimistic: 20 },
    ];
    for (const feature of features) {
        await libraryService.createFeature(actor, {
            key: feature.key,
            name: feature.name,
            category: "Core",
            subcategory: "Core",
            hours: {
                optimistic: feature.optimistic,
                mostLikely: feature.likely,
                pessimistic: feature.pessimistic,
            },
            mvp: true,
        });
    }
    return libraryService.publish(actor, {});
};

const lockedBrief = async (
    answers: Record<string, string> = { type: "market", pay: "yes", phase: "mvp" },
) => {
    const userId = owner();
    const brief = await briefService.create(userId, { text: good });
    await scopeService.saveAnswers(userId, brief.id, { version: 0, answers });
    await scopePackService.confirm(userId, brief.id);
    return { userId, briefId: brief.id };
};

beforeAll(async () => {
    cleanup = await connectIsolatedDb("estimate_snapshot");
    await Promise.all([
        AuditEventModel.init(),
        BriefModel.init(),
        BriefScopeModel.init(),
        ScopePackModel.init(),
        EstimateSnapshotModel.init(),
        LibraryFeatureModel.init(),
        LibraryVersionModel.init(),
        RateCardDraftModel.init(),
        RateCardVersionModel.init(),
    ]);
});

afterAll(async () => {
    await cleanup();
});

beforeEach(async () => {
    await Promise.all([
        BriefModel.deleteMany({}).exec(),
        BriefScopeModel.deleteMany({}).exec(),
        ScopePackModel.deleteMany({}).exec(),
        EstimateSnapshotModel.deleteMany({}).exec(),
        LibraryFeatureModel.deleteMany({}).exec(),
        LibraryVersionModel.deleteMany({}).exec(),
        RateCardDraftModel.deleteMany({}).exec(),
        RateCardVersionModel.deleteMany({}).exec(),
    ]);
});

describe("estimate snapshots (M9-T11)", () => {
    it("refuses a snapshot before the Scope Pack is locked, and when the library has no hours for a feature", async () => {
        const userId = owner();
        const brief = await briefService.create(userId, { text: good });
        await scopeService.saveAnswers(userId, brief.id, {
            version: 0,
            answers: { type: "market", pay: "yes", phase: "mvp" },
        });
        await seedLibrary();

        await expect(estimateSnapshotService.create(userId, brief.id)).rejects.toMatchObject({
            httpStatus: 412,
            message: expect.stringContaining("confirm your Scope Pack"),
        });

        // Lock the pack, but have the library carry no hours for `pay`.
        await scopePackService.confirm(userId, brief.id);
        const payRow = (await libraryService.snapshot()).draft.features.find(
            (f) => f.key === "pay",
        )!;
        await libraryService.removeFeature("pay", actor, payRow.version);
        await libraryService.publish(actor, {});

        await expect(estimateSnapshotService.create(userId, brief.id)).rejects.toMatchObject({
            httpStatus: 412,
            message: expect.stringContaining("pay"),
        });
        expect(await EstimateSnapshotModel.countDocuments()).toBe(0);
    });

    it("issues a snapshot pinned to the pack, library version and coefficients, and audits it", async () => {
        const published = await seedLibrary();
        const { userId, briefId } = await lockedBrief();

        const snapshot = await estimateSnapshotService.create(userId, briefId);
        expect(snapshot.number).toBe(1);
        expect(snapshot.state).toBe("valid");
        expect(snapshot.scopePack.number).toBe(1);
        expect(snapshot.scopePack.label).toBe("v01");
        expect(snapshot.libraryVersion).toBe(published.version);
        expect(snapshot.rateCardVersion).toBeNull();
        expect(snapshot.validityDays).toBe(30);
        // No rate card is published yet, so there is no price and the reason says so.
        expect(snapshot.price).toBeNull();
        expect(snapshot.priceBlocked?.row).toBe("rate-card");
        expect(snapshot.confidence.score).toBeGreaterThan(0);
        // A clean, well-answered marketplace brief clears the 75 gate and shows hours + weeks.
        expect(snapshot.confidence.gate).toBe("range");
        expect(snapshot.estimated).not.toBeNull();
        expect(snapshot.estimated?.full.expectedHours).toBeGreaterThan(0);
        expect(snapshot.estimated?.timelineWeeks[0]).toBeGreaterThanOrEqual(6);

        const row = await EstimateSnapshotModel.findOne({ number: 1 }).exec();
        expect(row?.checksum).toHaveLength(64);
        expect(row?.coefficients).toMatchObject({ overhead: 1.3 });
        expect(row?.inputs.featureKeys).toEqual(expect.arrayContaining(["base", "market", "pay"]));
        expect(row?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);

        const audit = await AuditEventModel.findOne({
            event: "estimate.snapshot_created",
            "metadata.briefId": briefId,
        }).exec();
        expect(audit?.metadata).toMatchObject({
            number: 1,
            scopePackNumber: 1,
            libraryVersion: published.version,
            gate: "range",
        });

        const current = await estimateSnapshotService.current(userId, briefId);
        expect(current.current?.number).toBe(1);
        expect(current.pendingChange).toBe(false);
        expect(current.nextNumber).toBe(2);
    });

    it("hides the number when the gate is analyst (N-AI-01), while the row still holds the computation", async () => {
        await seedLibrary();
        // "not sure" on login and seller is enough to fall into the analyst band.
        const { userId, briefId } = await lockedBrief({
            type: "market",
            seller: "ns",
            login: "ns",
            integ: "unknown",
            phase: "mvp",
        });

        const snapshot = await estimateSnapshotService.create(userId, briefId);
        expect(snapshot.confidence.gate).toBe("analyst");
        expect(snapshot.estimated).toBeNull();

        const row = await EstimateSnapshotModel.findOne({ number: 1 }).exec();
        expect(row?.confidence.gate).toBe("analyst");
        expect(row?.full.expectedHours).toBeGreaterThan(0);
    });

    it("refuses a duplicate while valid, and issues the next version once inputs change or it expires", async () => {
        await seedLibrary();
        const { userId, briefId } = await lockedBrief();

        const first = await estimateSnapshotService.create(userId, briefId);
        await expect(estimateSnapshotService.create(userId, briefId)).rejects.toMatchObject({
            httpStatus: 412,
            message: expect.stringContaining("Nothing has changed"),
        });

        // Answers change → new pack version → a new snapshot.
        const saved = await scopeService.getScope(userId, briefId);
        await scopeService.saveAnswers(userId, briefId, {
            version: saved.version,
            answers: { type: "market", pay: "no", phase: "mvp" },
        });
        await scopePackService.confirm(userId, briefId);
        const current = await estimateSnapshotService.current(userId, briefId);
        expect(current.pendingChange).toBe(true);

        const second = await estimateSnapshotService.create(userId, briefId);
        expect(second.number).toBe(2);
        expect(second.scopePack.number).toBe(2);
        // Turning payment off removed the "pay = yes" deduction.
        expect(second.confidence.score).toBeGreaterThan(first.confidence.score);

        const old = await estimateSnapshotService.byNumber(userId, briefId, 1);
        expect(old.state).toBe("superseded");
        expect(old.confidence).toEqual(first.confidence);
        expect(old.estimated).toEqual(first.estimated);

        // Expire the current snapshot: the same inputs may be re-issued with a fresh window.
        await EstimateSnapshotModel.updateOne(
            { briefId: new Types.ObjectId(briefId), number: 2 },
            { $set: { expiresAt: new Date(Date.now() - 1000) } },
        ).exec();
        expect((await estimateSnapshotService.current(userId, briefId)).current).toBeNull();
        expect((await estimateSnapshotService.byNumber(userId, briefId, 2)).state).toBe("expired");
        const third = await estimateSnapshotService.create(userId, briefId);
        expect(third.number).toBe(3);
        expect(third.state).toBe("valid");
        // Once replaced, the expired snapshot reads as superseded — the later state wins.
        expect((await estimateSnapshotService.byNumber(userId, briefId, 2)).state).toBe(
            "superseded",
        );

        const history = await estimateSnapshotService.history(userId, briefId);
        expect(history.versions.map((row) => [row.number, row.state])).toEqual([
            [3, "valid"],
            [2, "superseded"],
            [1, "superseded"],
        ]);
        expect(await EstimateSnapshotModel.countDocuments({ status: "current" })).toBe(1);
    });

    it("pins the published rate card version and prices the range from it (N-RATE-01)", async () => {
        await seedLibrary();
        const { userId, briefId } = await lockedBrief();
        await rateCardService.save(actor, {
            version: 0,
            pmShareBps: 1000,
            rates: { ux: 250_000, fe: 300_000, be: 320_000, mob: 340_000, qa: 180_000 },
        });
        await rateCardService.publish(actor, {});

        const snapshot = await estimateSnapshotService.create(userId, briefId);
        expect(snapshot.rateCardVersion).toBe(1);
        // The customer sees the range only: never the rates, the lines or the PM share.
        expect(snapshot.priceBlocked).toBeNull();
        expect(snapshot.price).toMatchObject({ currency: "BDT", rateCardVersion: 1 });
        expect(snapshot.price?.lowMinor).toBeGreaterThan(0);
        expect(snapshot.price!.highMinor).toBeGreaterThan(snapshot.price!.lowMinor);
        expect(Object.keys(snapshot.price!).sort()).toEqual([
            "currency",
            "exponent",
            "highMinor",
            "lowMinor",
            "rateCardVersion",
        ]);
        const row = await EstimateSnapshotModel.findOne({ number: 1 }).exec();
        expect(row?.rateCardVersion).toBe(1);
    });

    it("lets the database refuse two current snapshots for one brief", async () => {
        await seedLibrary();
        const { userId, briefId } = await lockedBrief();
        await estimateSnapshotService.create(userId, briefId);

        await expect(
            EstimateSnapshotModel.create({
                briefId: new Types.ObjectId(briefId),
                number: 2,
                status: "current",
                scopePackNumber: 1,
                scopePackChecksum: "x",
                libraryVersion: 1,
                libraryChecksum: "y",
                rateCardVersion: null,
                inputs: {
                    featureKeys: [],
                    mvpKeys: [],
                    openQuestions: 0,
                    integ: null,
                    answers: {},
                },
                risk: 1,
                full: { expectedHours: 1, lowHours: 1, highHours: 1 },
                mvp: { expectedHours: 1, lowHours: 1, highHours: 1 },
                roles: [],
                drivers: [],
                timelineWeeks: [6, 8],
                confidence: { score: 80, level: "high", gate: "range", reason: "" },
                price: null,
                priceBlocked: { row: "N-RATE-01", reason: "" },
                coefficients: {},
                validityDays: 30,
                issuedAt: new Date(),
                expiresAt: new Date(),
                supersededAt: null,
                checksum: "dup",
                createdAt: new Date(),
            }),
        ).rejects.toMatchObject({ code: 11000 });
    });

    it("is scoped to the owner, and dies with the draft brief it came from", async () => {
        await seedLibrary();
        const { userId, briefId } = await lockedBrief();
        await estimateSnapshotService.create(userId, briefId);
        const stranger = owner();

        await expect(estimateSnapshotService.current(stranger, briefId)).rejects.toMatchObject({
            httpStatus: 404,
        });
        await expect(estimateSnapshotService.history(stranger, briefId)).rejects.toMatchObject({
            httpStatus: 404,
        });
        await expect(estimateSnapshotService.byNumber(stranger, briefId, 1)).rejects.toMatchObject({
            httpStatus: 404,
        });
        await expect(estimateSnapshotService.create(stranger, briefId)).rejects.toMatchObject({
            httpStatus: 404,
        });
        await expect(estimateSnapshotService.byNumber(userId, briefId, 9)).rejects.toMatchObject({
            httpStatus: 404,
        });

        await briefService.remove(userId, briefId);
        expect(await EstimateSnapshotModel.countDocuments()).toBe(0);

        const abandoned = await lockedBrief();
        await estimateSnapshotService.create(abandoned.userId, abandoned.briefId);
        await briefService.purgeAbandoned(new Date(Date.now() + 400 * 86_400_000));
        expect(await EstimateSnapshotModel.countDocuments()).toBe(0);
    });
});
