import { Types } from "mongoose";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { default_estimate_rules } from "@modules/estimate/estimate-rules.constants.js";
import { EstimateRulesDraftModel } from "@modules/estimate/models/estimate-rules-draft.model.js";
import { EstimateRulesVersionModel } from "@modules/estimate/models/estimate-rules-version.model.js";
import { estimateRulesService } from "@modules/estimate/services/estimate-rules.service.js";
import { estimate_coefficients } from "@modules/estimate/estimate.constants.js";
import { computeEstimate } from "@modules/estimate/estimate.engine.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Estimation rules (N-EST-03): built-in version 1, draft then publish, value limits, two-person publish, and the
 * engine really using the published version.
 */

let cleanup: () => Promise<void>;
const alice = new Types.ObjectId().toString();
const bob = new Types.ObjectId().toString();

beforeAll(async () => {
    cleanup = await connectIsolatedDb("estimate-rules");
    await Promise.all([
        AuditEventModel.init(),
        EstimateRulesDraftModel.init(),
        EstimateRulesVersionModel.init(),
    ]);
});
afterAll(async () => {
    await cleanup();
});
beforeEach(async () => {
    await Promise.all([
        EstimateRulesDraftModel.deleteMany({}).exec(),
        EstimateRulesVersionModel.deleteMany({}).exec(),
        StaffModel.deleteMany({}).exec(),
    ]);
});

const catalog = {
    base: { key: "base", name: "Base", optimistic: 10, mostLikely: 20, pessimistic: 40 },
} as never;

describe("estimation rules (N-EST-03)", () => {
    it("starts at the built-in launch values as version 1, with no seeded rows", async () => {
        const snap = await estimateRulesService.snapshot();
        expect(snap.published.version).toBe(1);
        expect(snap.published.builtIn).toBe(true);
        expect(snap.published.rules).toEqual(default_estimate_rules);
        expect(snap.draft.isSet).toBe(false);
        const current = await estimateRulesService.current();
        expect(current.version).toBe(1);
        expect(current.coefficients.sigma_upper).toBe(estimate_coefficients.sigma_upper);
        expect(current.coefficients.risk.base).toBeCloseTo(estimate_coefficients.risk.base, 10);
    });

    it("refuses out-of-range values and a medium line at or above the high line", async () => {
        await expect(
            estimateRulesService.save(alice, { version: 0, rules: { contingency: 90 } }),
        ).rejects.toMatchObject({ httpStatus: 400 });
        await expect(
            estimateRulesService.save(alice, { version: 0, rules: { med: 70, high: 60 } }),
        ).rejects.toMatchObject({ httpStatus: 400 });
        expect((await estimateRulesService.snapshot()).draft.isSet).toBe(false);
    });

    it("saves with compare-and-set and audits the save", async () => {
        const first = await estimateRulesService.save(alice, { version: 0, rules: { unsure: 15 } });
        expect(first.version).toBe(1);
        expect(first.rules.unsure).toBe(15);
        expect(first.rules.high).toBe(default_estimate_rules.high);
        await expect(
            estimateRulesService.save(bob, { version: 0, rules: { unsure: 16 } }),
        ).rejects.toMatchObject({ httpStatus: 409 });
        await expect(
            estimateRulesService.save(bob, { version: 7, rules: { unsure: 16 } }),
        ).rejects.toMatchObject({ httpStatus: 409 });
        const second = await estimateRulesService.save(bob, { version: 1, rules: { unsure: 16 } });
        expect(second.version).toBe(2);
        expect(await AuditEventModel.countDocuments({ event: "estimate_rules.draft_saved" })).toBe(
            2,
        );
    });

    it("needs a different admin to publish, and refuses an unchanged draft", async () => {
        await expect(estimateRulesService.publish(bob, {})).rejects.toMatchObject({
            httpStatus: 400,
        });
        await estimateRulesService.save(alice, { version: 0, rules: { contingency: 20 } });
        await expect(estimateRulesService.publish(alice, {})).rejects.toMatchObject({
            httpStatus: 409,
        });
        const published = await estimateRulesService.publish(bob, { note: "More buffer" });
        expect(published.version).toBe(2);
        expect(published.draftedBy).toBe(alice);
        expect(published.publishedBy).toBe(bob);
        // The draft is now the same as what is live.
        await expect(estimateRulesService.publish(bob, {})).rejects.toMatchObject({
            httpStatus: 409,
        });
        const snap = await estimateRulesService.snapshot();
        expect(snap.published.version).toBe(2);
        expect(snap.history.map((h) => h.version)).toEqual([2, 1]);
        expect(snap.hasUnpublishedChanges).toBe(false);
    });

    it("changes what the engine computes only after publishing, and never rewrites older versions", async () => {
        const input = { catalog, featureKeys: ["base"], mvpKeys: [], answers: { login: "ns" } };
        const before = computeEstimate(input, (await estimateRulesService.current()).coefficients);

        await estimateRulesService.save(alice, {
            version: 0,
            rules: { contingency: 30, unsure: 20 },
        });
        const stillOld = computeEstimate(
            input,
            (await estimateRulesService.current()).coefficients,
        );
        expect(stillOld.risk).toBe(before.risk);

        await estimateRulesService.publish(bob, {});
        const live = await estimateRulesService.current();
        expect(live.version).toBe(2);
        const after = computeEstimate(input, live.coefficients);
        expect(after.risk).toBeCloseTo(1.3, 10);
        expect(after.confidence.score).toBe(100 - 20);
        expect(before.confidence.score).toBe(100 - default_estimate_rules.unsure);

        const rows = await EstimateRulesVersionModel.find().lean().exec();
        expect(rows).toHaveLength(1);
        expect(rows[0]?.rules.unsure).toBe(20);
    });

    it("uses the normal quantile when the percentile changes", async () => {
        await estimateRulesService.save(alice, { version: 0, rules: { pctl: 95 } });
        await estimateRulesService.publish(bob, {});
        const { coefficients } = await estimateRulesService.current();
        expect(coefficients.sigma_upper).toBeCloseTo(1.645, 2);
    });

    it("lets a sole active admin publish their own draft only after a day, and records it", async () => {
        await StaffModel.create({
            email: "sole@example.com",
            name: "Sole Admin",
            role: "admin",
            status: "active",
            passwordHash: "x",
        });
        await estimateRulesService.save(alice, { version: 0, rules: { contingency: 25 } });
        await expect(estimateRulesService.publish(alice, {})).rejects.toMatchObject({
            httpStatus: 409,
        });

        await EstimateRulesDraftModel.updateOne(
            {},
            { $set: { updatedAt: new Date(Date.now() - 25 * 3_600_000) } },
        );
        const published = await estimateRulesService.publish(alice, {});
        expect(published.version).toBe(2);
        const audit = await AuditEventModel.findOne({ event: "estimate_rules.published" }).lean();
        expect(audit?.metadata).toMatchObject({ selfPublished: true });
    });

    it("keeps the two-person rule once there are two active admins, even after a day", async () => {
        for (const email of ["a@example.com", "b@example.com"]) {
            await StaffModel.create({
                email,
                name: email,
                role: "admin",
                status: "active",
                passwordHash: "x",
            });
        }
        await estimateRulesService.save(alice, { version: 0, rules: { contingency: 25 } });
        await EstimateRulesDraftModel.updateOne(
            {},
            { $set: { updatedAt: new Date(Date.now() - 48 * 3_600_000) } },
        );
        await expect(estimateRulesService.publish(alice, {})).rejects.toMatchObject({
            httpStatus: 409,
        });
        const byOther = await estimateRulesService.publish(bob, {});
        expect(byOther.version).toBe(2);
        const audit = await AuditEventModel.findOne({ event: "estimate_rules.published" }).lean();
        expect(audit?.metadata).toMatchObject({ selfPublished: false });
    });
});
