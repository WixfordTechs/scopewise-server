import { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { BriefScopeModel } from "@modules/scope/models/brief-scope.model.js";
import { briefService } from "@modules/brief/services/brief.service.js";
import { scopeService } from "@modules/scope/services/scope.service.js";
import { deriveScope } from "@modules/scope/scope.derive.js";
import { visibleQuestions } from "@modules/scope/questions.js";
import { libraryService } from "@modules/library/services/library.service.js";
import { LibraryFeatureModel } from "@modules/library/models/library-feature.model.js";
import { LibraryVersionModel } from "@modules/library/models/library-version.model.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Questions, answers and scope derivation (M9-T09).
 *
 * What is tested here is the promise the module makes: the scope is always the derivation of the answers stored
 * beside it, only visible questions survive, a submitted brief's scope is frozen, and the scope row dies with the
 * draft brief it belongs to (DS-11's retention row for this module).
 */

let cleanup: () => Promise<void>;
const actor = new Types.ObjectId().toString();
const owner = (): string => new Types.ObjectId().toString();

beforeAll(async () => {
    cleanup = await connectIsolatedDb("scope");
    await Promise.all([
        AuditEventModel.init(),
        BriefModel.init(),
        BriefScopeModel.init(),
        LibraryFeatureModel.init(),
        LibraryVersionModel.init(),
    ]);
});

afterAll(async () => {
    await cleanup();
});

beforeEach(async () => {
    await Promise.all([
        BriefModel.deleteMany({}).exec(),
        BriefScopeModel.deleteMany({}).exec(),
        LibraryFeatureModel.deleteMany({}).exec(),
        LibraryVersionModel.deleteMany({}).exec(),
    ]);
});

const good = "I need a marketplace where sellers list items and buyers pay by card.";

const withBrief = async () => {
    const userId = owner();
    const brief = await briefService.create(userId, { text: good });
    return { userId, briefId: brief.id };
};

describe("questions and answers (M9-T09)", () => {
    it("shows only the questions that apply to the answers so far", async () => {
        const { userId, briefId } = await withBrief();

        const empty = await scopeService.questionsFor(userId, briefId);
        expect(empty.questions.map((q) => q.id)).toEqual([
            "type",
            "platform",
            "pay",
            "integ",
            "login",
            "phase",
        ]);

        await scopeService.saveAnswers(userId, briefId, {
            version: 0,
            answers: { type: "saas" },
        });
        const saas = await scopeService.questionsFor(userId, briefId);
        expect(saas.questions.map((q) => q.id)).toContain("team");
        expect(saas.questions.map((q) => q.id)).not.toContain("seller");

        // The next question is the first one still unanswered; an answered question does not come back.
        const scope = await scopeService.getScope(userId, briefId);
        expect(scope.nextQuestions.map((q) => q.id)).toEqual([
            "team",
            "platform",
            "pay",
            "integ",
            "login",
            "phase",
        ]);
    });

    it("derives confirmed, assumed, excluded, review items and open questions", () => {
        const scope = deriveScope({
            answers: {
                type: "market",
                seller: "ns",
                platform: "later",
                pay: "yes",
                integ: "unknown",
                login: "ns",
                phase: "mvp",
            },
        });

        const byStatus = (status: string) =>
            scope.items.filter((item) => item.status === status).map((item) => item.featureKey);

        expect(byStatus("confirmed")).toEqual(expect.arrayContaining(["base", "market", "pay"]));
        expect(byStatus("assumed")).toEqual(
            expect.arrayContaining(["seller", "integUnknown", "social"]),
        );
        expect(scope.items.find((item) => item.name === "Native mobile apps")?.status).toBe(
            "excluded",
        );
        // Every assumed item has an open question a person can act on.
        expect(scope.openQuestions.map((question) => question.questionId)).toEqual([
            "seller",
            "platform",
            "integ",
            "login",
        ]);
    });

    it("sends a custom project to review instead of pretending it is in the library", () => {
        const scope = deriveScope({ answers: { type: "custom", phase: "full" } });
        const custom = scope.items.find((item) => item.featureKey === "custom");
        expect(custom).toMatchObject({ status: "review" });
        expect(custom?.note).toMatch(/analyst review/);
    });

    it("stores the answers with the derivation in one write, and refuses a stale version", async () => {
        const { userId, briefId } = await withBrief();

        const first = await scopeService.saveAnswers(userId, briefId, {
            version: 0,
            answers: { type: "market", pay: "yes", phase: "mvp" },
        });
        expect(first.version).toBe(1);
        expect(first.scope.features).toEqual(
            expect.arrayContaining([
                { key: "base", mvp: true },
                { key: "market", mvp: true },
                { key: "pay", mvp: true },
            ]),
        );

        await expect(
            scopeService.saveAnswers(userId, briefId, {
                version: 0,
                answers: { type: "market", pay: "no", phase: "mvp" },
            }),
        ).rejects.toMatchObject({ httpStatus: 409 });

        const second = await scopeService.saveAnswers(userId, briefId, {
            version: 1,
            answers: { type: "market", pay: "no", phase: "mvp" },
        });
        expect(second.version).toBe(2);
        expect(second.scope.features.map((feature) => feature.key)).not.toContain("pay");
        // An excluded item has no feature key: it is scope text, not work.
        expect(second.scope.items.find((item) => item.name === "Online payments")?.status).toBe(
            "excluded",
        );
    });

    it("refuses an option that is not in the catalog, and drops an answer to a hidden question", async () => {
        const { userId, briefId } = await withBrief();

        await expect(
            scopeService.saveAnswers(userId, briefId, {
                version: 0,
                // `seller` is a marketplace question; on a SaaS project it does not apply.
                answers: { type: "saas", team: "yes", seller: "yes" },
            }),
        ).resolves.toMatchObject({ version: 1 });

        const stored = await scopeService.getScope(userId, briefId);
        expect(stored.answers).toEqual({ type: "saas", team: "yes" });
        expect(stored.scope.features.map((feature) => feature.key)).toContain("team");
        expect(stored.scope.features.map((feature) => feature.key)).not.toContain("seller");

        await expect(
            scopeService.saveAnswers(userId, briefId, {
                version: stored.version,
                answers: { type: "saas", team: "maybe" },
            }),
        ).rejects.toMatchObject({ name: "ValidationError" });
    });

    it("uses the published library's feature name and ignores the draft", async () => {
        const { userId, briefId } = await withBrief();
        await libraryService.createFeature(actor, {
            key: "base",
            name: "Accounts and admin (published)",
            category: "Core",
            subcategory: "Accounts",
            hours: { optimistic: 10, mostLikely: 20, pessimistic: 30 },
            mvp: true,
        });
        await libraryService.publish(actor, {});
        const draft = await libraryService.snapshot();
        await libraryService.updateFeature("base", actor, {
            version: draft.draft.features.find((f) => f.key === "base")!.version,
            name: "Accounts (unpublished rename)",
        });

        const saved = await scopeService.saveAnswers(userId, briefId, {
            version: 0,
            answers: { type: "market" },
        });
        expect(saved.scope.items.find((item) => item.featureKey === "base")?.name).toBe(
            "Accounts and admin (published)",
        );
    });

    it("keeps a submitted brief's scope frozen", async () => {
        const { userId, briefId } = await withBrief();
        await scopeService.saveAnswers(userId, briefId, {
            version: 0,
            answers: { type: "market", phase: "mvp" },
        });
        const brief = await briefService.get(userId, briefId);
        await briefService.submit(userId, briefId, brief.version);

        await expect(
            scopeService.saveAnswers(userId, briefId, {
                version: 1,
                answers: { type: "market", phase: "full" },
            }),
        ).rejects.toMatchObject({ httpStatus: 412 });
    });

    it("scopes every read and write to the owner, and keeps the answer view honest", async () => {
        const { userId, briefId } = await withBrief();
        const stranger = owner();

        await expect(scopeService.getScope(stranger, briefId)).rejects.toMatchObject({
            httpStatus: 404,
        });
        await expect(
            scopeService.saveAnswers(stranger, briefId, { version: 0, answers: { type: "saas" } }),
        ).rejects.toMatchObject({ httpStatus: 404 });
        await expect(scopeService.questionsFor(stranger, briefId)).rejects.toMatchObject({
            httpStatus: 404,
        });

        const empty = await scopeService.getScope(userId, briefId);
        expect(empty.version).toBe(0);
        expect(empty.scope.items).toEqual([]);
        expect(empty.nextQuestions.map((q) => q.id)).toEqual(visibleQuestions({}).map((q) => q.id));
    });

    it("takes the scope row with the draft brief it belongs to (DS-11 retention row)", async () => {
        const { userId, briefId } = await withBrief();
        await scopeService.saveAnswers(userId, briefId, {
            version: 0,
            answers: { type: "booking", staff: "yes" },
        });
        expect(await BriefScopeModel.countDocuments()).toBe(1);

        await briefService.remove(userId, briefId);
        expect(await BriefScopeModel.countDocuments()).toBe(0);

        // And the 12-month sweep does the same for an abandoned draft.
        const abandoned = await withBrief();
        await scopeService.saveAnswers(abandoned.userId, abandoned.briefId, {
            version: 0,
            answers: { type: "saas" },
        });
        await briefService.purgeAbandoned(new Date(Date.now() + 400 * 86_400_000));
        expect(await BriefScopeModel.countDocuments()).toBe(0);
        expect(await BriefModel.countDocuments()).toBe(0);
    });
});
