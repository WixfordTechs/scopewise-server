import { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { BriefScopeModel } from "@modules/scope/models/brief-scope.model.js";
import { ScopePackModel } from "@modules/scope/models/scope-pack.model.js";
import { ReviewModel } from "@modules/review/models/review.model.js";
import { CrmLeadModel } from "@modules/crm/models/crm-lead.model.js";
import { reviewIntakeService } from "@modules/review/services/review-intake.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { publishGate } from "@modules/marketplace/publish-gate.js";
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
import { connectIsolatedDb } from "./helpers.js";

/**
 * Estimate to review routing (R7-03, N-AI-01): an estimate that needs an analyst opens one review for that snapshot
 * (once), a high-confidence estimate opens none, and a project made from the brief cannot be published until the
 * review is approved.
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
        { key: "custom", name: "Custom build", optimistic: 20, likely: 40, pessimistic: 80 },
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
    cleanup = await connectIsolatedDb("review_routing");
    await Promise.all([
        AuditEventModel.init(),
        BriefModel.init(),
        BriefScopeModel.init(),
        ScopePackModel.init(),
        EstimateSnapshotModel.init(),
        ReviewModel.init(),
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
        ReviewModel.deleteMany({}).exec(),
        CrmLeadModel.deleteMany({}).exec(),
        LibraryFeatureModel.deleteMany({}).exec(),
        LibraryVersionModel.deleteMany({}).exec(),
        RateCardDraftModel.deleteMany({}).exec(),
        RateCardVersionModel.deleteMany({}).exec(),
    ]);
});

describe("estimate routing", () => {
    it("opens one review for an estimate that needs an analyst, with the hours and the open questions", async () => {
        await seedLibrary();
        const { userId, briefId } = await lockedBrief({ type: "custom", pay: "yes", phase: "mvp" });
        const view = await estimateSnapshotService.create(userId, briefId);
        expect(view.confidence.gate).toBe("analyst");
        const snapshot = await EstimateSnapshotModel.findOne({ briefId }).lean();
        const reviews = await ReviewModel.find({ snapshotRef: snapshot?._id }).lean();
        expect(reviews).toHaveLength(1);
        const review = reviews[0]!;
        expect(review).toMatchObject({ status: "open", type: "custom", language: "en" });
        expect(review.briefRef?.toString()).toBe(briefId);
        expect(review.estimate.lowMinor).toBe(0);
        expect(review.items.length).toBeGreaterThan(0);
        expect(review.items.some((item) => item.hours)).toBe(true);
        expect(review.createdBy).toBeUndefined();
    });

    it("opens no review when the estimate shows a range on its own", async () => {
        await seedLibrary();
        const { userId, briefId } = await lockedBrief();
        const view = await estimateSnapshotService.create(userId, briefId);
        expect(view.confidence.gate).toBe("range");
        expect(await ReviewModel.countDocuments({})).toBe(0);
        expect((await publishGate.check({ briefId: new Types.ObjectId(briefId) })).allowed).toBe(
            true,
        );
    });

    it("holds publishing until the review is approved, and explains a return", async () => {
        await seedLibrary();
        const { userId, briefId } = await lockedBrief({ type: "custom", pay: "yes", phase: "mvp" });
        await estimateSnapshotService.create(userId, briefId);
        const project = { briefId: new Types.ObjectId(briefId) };
        const waiting = await publishGate.check(project);
        expect(waiting.allowed).toBe(false);
        expect(waiting.reason).toMatch(/still checking/);

        await ReviewModel.updateOne(
            { briefRef: briefId },
            { status: "returned", returnNote: "Please split the integrations" },
        );
        const returned = await publishGate.check(project);
        expect(returned.allowed).toBe(false);
        expect(returned.reason).toMatch(/split the integrations/);

        await ReviewModel.updateOne({ briefRef: briefId }, { status: "approved" });
        expect((await publishGate.check(project)).allowed).toBe(true);
    });

    it("does not gate a project that has no brief", async () => {
        expect((await publishGate.check({ briefId: null })).allowed).toBe(true);
    });

    it("sends a no-number estimate to a client lead instead of a review (N-AI-01: unreachable today, kept honest)", async () => {
        const { briefId } = await lockedBrief();
        await withTransaction((session) =>
            reviewIntakeService.route(
                {
                    briefId: new Types.ObjectId(briefId),
                    snapshotId: new Types.ObjectId(),
                    pack: { items: [], openQuestions: [], answers: {} },
                    hours: new Map(),
                    gate: "no_number",
                    confidence: 40,
                    fullExpectedHours: 0,
                },
                session,
            ),
        );
        expect(await ReviewModel.countDocuments({})).toBe(0);
        const leads = await CrmLeadModel.find({ source: "Estimate (low confidence)" }).lean();
        expect(leads).toHaveLength(1);
        expect(leads[0]?.kind).toBe("client");
    });
});
