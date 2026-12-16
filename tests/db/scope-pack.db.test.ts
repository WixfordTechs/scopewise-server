import { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { BriefScopeModel } from "@modules/scope/models/brief-scope.model.js";
import { ScopePackModel } from "@modules/scope/models/scope-pack.model.js";
import { briefService } from "@modules/brief/services/brief.service.js";
import { scopeService } from "@modules/scope/services/scope.service.js";
import { scopePackService } from "@modules/scope/services/scope-pack.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Scope Pack versions and lock (M9-T10).
 *
 * Tested promises: confirming locks a numbered snapshot (`v01`) and never edits it; a change creates the next
 * version and supersedes the previous one; confirming with nothing changed is refused rather than duplicated; the
 * database allows at most one `locked` pack per brief; every write is audited; another account sees nothing; and
 * the packs die with the draft brief they came from.
 */

let cleanup: () => Promise<void>;
const owner = (): string => new Types.ObjectId().toString();
const good = "I need a booking site for my clinic with online payment and reminders.";

beforeAll(async () => {
    cleanup = await connectIsolatedDb("scopepack");
    await Promise.all([
        AuditEventModel.init(),
        BriefModel.init(),
        BriefScopeModel.init(),
        ScopePackModel.init(),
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
    ]);
});

const confirmedBrief = async (
    answers: Record<string, string> = { type: "booking", staff: "yes", phase: "mvp" },
) => {
    const userId = owner();
    const brief = await briefService.create(userId, { text: good });
    await scopeService.saveAnswers(userId, brief.id, { version: 0, answers });
    return { userId, briefId: brief.id };
};

describe("Scope Pack versions and lock (M9-T10)", () => {
    it("has no pack before confirmation and reports a pending change once answers exist", async () => {
        const { userId, briefId } = await confirmedBrief();

        const before = await scopePackService.current(userId, briefId);
        expect(before.current).toBeNull();
        expect(before.latestNumber).toBe(0);
        expect(before.nextNumber).toBe(1);
        expect(before.pendingChange).toBe(true);
        expect(await scopePackService.versions(userId, briefId)).toEqual({ versions: [] });
    });

    it("refuses to lock a brief with no derived scope", async () => {
        const userId = owner();
        const brief = await briefService.create(userId, { text: good });

        await expect(scopePackService.confirm(userId, brief.id)).rejects.toMatchObject({
            httpStatus: 412,
        });
    });

    it("confirms v01 as an immutable, locked snapshot and audits it", async () => {
        const { userId, briefId } = await confirmedBrief();

        const pack = await scopePackService.confirm(userId, briefId);
        expect(pack.number).toBe(1);
        expect(pack.label).toBe("v01");
        expect(pack.status).toBe("locked");
        expect(pack.supersededAt).toBeNull();
        expect(pack.scope.features.map((feature) => feature.key)).toEqual(
            expect.arrayContaining(["base", "booking", "staff"]),
        );
        expect(pack.answers).toEqual({ type: "booking", staff: "yes", phase: "mvp" });

        const after = await scopePackService.current(userId, briefId);
        expect(after.current?.label).toBe("v01");
        expect(after.pendingChange).toBe(false);
        expect(after.nextNumber).toBe(2);

        const audit = await AuditEventModel.findOne({
            event: "scope_pack.locked",
            "metadata.briefId": briefId,
        }).exec();
        expect(audit?.metadata).toMatchObject({
            briefId,
            number: 1,
            items: pack.scope.items.length,
        });
        expect(audit?.metadata.supersedes ?? null).toBeNull();
    });

    it("refuses a second confirm when nothing changed, and creates v02 when it did", async () => {
        const { userId, briefId } = await confirmedBrief();

        const v01 = await scopePackService.confirm(userId, briefId);
        await expect(scopePackService.confirm(userId, briefId)).rejects.toMatchObject({
            httpStatus: 412,
        });

        // A change while the brief is still a draft: pay becomes excluded, phase becomes full.
        const saved = await scopeService.getScope(userId, briefId);
        await scopeService.saveAnswers(userId, briefId, {
            version: saved.version,
            answers: { type: "booking", staff: "yes", pay: "no", phase: "full" },
        });
        expect((await scopePackService.current(userId, briefId)).pendingChange).toBe(true);

        const v02 = await scopePackService.confirm(userId, briefId);
        expect(v02.number).toBe(2);
        expect(v02.label).toBe("v02");
        expect(v02.status).toBe("locked");
        expect(v02.scope.features.map((feature) => feature.key)).not.toContain("pay");

        // v01 is kept exactly as it was and marked superseded; v02 is the only locked version.
        const old = await scopePackService.version(userId, briefId, 1);
        expect(old.checksum).toBe(v01.checksum);
        expect(old.status).toBe("superseded");
        expect(old.supersededAt).not.toBeNull();
        expect(old.scope).toEqual(v01.scope);

        const history = await scopePackService.versions(userId, briefId);
        expect(history.versions.map((row) => [row.label, row.status])).toEqual([
            ["v02", "locked"],
            ["v01", "superseded"],
        ]);
        expect(await ScopePackModel.countDocuments({ status: "locked" })).toBe(1);

        const audit = await AuditEventModel.find({
            event: "scope_pack.locked",
            "metadata.briefId": briefId,
        })
            .sort({ createdAt: 1 })
            .exec();
        expect(audit.map((row) => row.metadata.number)).toEqual([1, 2]);
        expect(audit[1]?.metadata).toMatchObject({ supersedes: 1 });
    });

    it("lets the database refuse two locked packs for one brief", async () => {
        const { userId, briefId } = await confirmedBrief();
        await scopePackService.confirm(userId, briefId);

        await expect(
            ScopePackModel.create({
                briefId: new Types.ObjectId(briefId),
                number: 2,
                status: "locked",
                answers: {},
                items: [],
                features: [],
                openQuestions: [],
                checksum: "a-duplicate-locked-pack",
                lockedAt: new Date(),
                createdAt: new Date(),
            }),
        ).rejects.toMatchObject({ code: 11000 });
    });

    it("keeps a submitted brief's pack exactly as confirmed", async () => {
        const { userId, briefId } = await confirmedBrief();
        const v01 = await scopePackService.confirm(userId, briefId);
        const brief = await briefService.get(userId, briefId);
        await briefService.submit(userId, briefId, brief.version);

        // Answers are frozen after submit, so nothing can move the pack — confirming again is a 412, not v02.
        await expect(scopePackService.confirm(userId, briefId)).rejects.toMatchObject({
            httpStatus: 412,
        });
        const still = await scopePackService.current(userId, briefId);
        expect(still.current?.checksum).toBe(v01.checksum);
        expect(still.pendingChange).toBe(false);
    });

    it("is scoped to the owner: another account sees nothing and cannot confirm", async () => {
        const { userId, briefId } = await confirmedBrief();
        await scopePackService.confirm(userId, briefId);
        const stranger = owner();

        await expect(scopePackService.current(stranger, briefId)).rejects.toMatchObject({
            httpStatus: 404,
        });
        await expect(scopePackService.versions(stranger, briefId)).rejects.toMatchObject({
            httpStatus: 404,
        });
        await expect(scopePackService.version(stranger, briefId, 1)).rejects.toMatchObject({
            httpStatus: 404,
        });
        await expect(scopePackService.confirm(stranger, briefId)).rejects.toMatchObject({
            httpStatus: 404,
        });
        await expect(scopePackService.version(userId, briefId, 99)).rejects.toMatchObject({
            httpStatus: 404,
        });
    });

    it("takes the pack versions with the draft brief they belong to", async () => {
        const { userId, briefId } = await confirmedBrief();
        await scopePackService.confirm(userId, briefId);
        expect(await ScopePackModel.countDocuments()).toBe(1);

        await briefService.remove(userId, briefId);
        expect(await ScopePackModel.countDocuments()).toBe(0);

        const abandoned = await confirmedBrief();
        await scopePackService.confirm(abandoned.userId, abandoned.briefId);
        await briefService.purgeAbandoned(new Date(Date.now() + 400 * 86_400_000));
        expect(await ScopePackModel.countDocuments()).toBe(0);
    });
});
