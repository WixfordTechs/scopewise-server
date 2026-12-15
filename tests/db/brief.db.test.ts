import { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { briefService } from "@modules/brief/services/brief.service.js";
import { createBriefSchema } from "@modules/brief/brief.schemas.js";
import { brief_draft_retention_days } from "@modules/brief/brief.constants.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Brief intake (M9-T06).
 *
 * The suite covers the four promises this module makes: the prototype's limits are enforced server-side, one
 * customer can never touch another's brief, a draft expires while a submitted brief does not, and erasure keeps
 * the text while removing the person (DS-11).
 */

let cleanup: () => Promise<void>;
const owner = (): string => new Types.ObjectId().toString();

beforeAll(async () => {
    cleanup = await connectIsolatedDb("brief");
    await Promise.all([AuditEventModel.init(), BriefModel.init()]);
});

afterAll(async () => {
    await cleanup();
});

beforeEach(async () => {
    await BriefModel.deleteMany({}).exec();
});

const good = "I need a marketplace where sellers list items and buyers pay by card.";

describe("brief intake (M9-T06)", () => {
    it("enforces the quick-estimate limits on the server, not only in the browser", () => {
        expect(createBriefSchema.safeParse({ text: "Three words here" }).success).toBe(true);
        const tooFewWords = createBriefSchema.safeParse({ text: "Two words" });
        expect(tooFewWords.success).toBe(false);
        expect(tooFewWords.error?.issues[0]?.message).toMatch(/at least 3 words/);

        const tooLong = createBriefSchema.safeParse({ text: `${"word ".repeat(200)}` });
        expect(tooLong.success).toBe(false);
        expect(tooLong.error?.issues[0]?.message).toMatch(/600 characters/);
    });

    it("detects Bangla script instead of trusting a client's claim", async () => {
        const userId = owner();
        const bangla = await briefService.create(userId, {
            text: "আমার একটি অনলাইন দোকান দরকার যেখানে পণ্য বিক্রি হবে।",
        });
        expect(bangla.language).toBe("bn");

        const english = await briefService.create(userId, { text: good });
        expect(english.language).toBe("en");
        expect(english.charCount).toBe(good.length);
        expect(english.wordCount).toBe(good.split(/\s+/).length);
    });

    it("starts as a draft with a 12-month purge date (DS-11)", async () => {
        const brief = await briefService.create(owner(), { text: good });
        expect(brief.status).toBe("draft");
        expect(brief.purgeAfter).not.toBeNull();

        const days = Math.round(
            (Date.parse(brief.purgeAfter ?? "") - Date.parse(brief.createdAt)) / 86_400_000,
        );
        expect(days).toBe(brief_draft_retention_days);
    });

    it("keeps every read and write scoped to the owner", async () => {
        const mine = owner();
        const theirs = owner();
        const brief = await briefService.create(mine, { text: good });

        await expect(briefService.get(theirs, brief.id)).rejects.toMatchObject({ httpStatus: 404 });
        await expect(
            briefService.update(theirs, brief.id, { version: 1, text: good }),
        ).rejects.toMatchObject({ httpStatus: 404 });
        await expect(briefService.submit(theirs, brief.id, 1)).rejects.toMatchObject({
            httpStatus: 404,
        });
        await expect(briefService.remove(theirs, brief.id)).rejects.toMatchObject({
            httpStatus: 404,
        });

        expect(await briefService.list(theirs)).toEqual([]);
        expect(await briefService.list(mine)).toHaveLength(1);
    });

    it("edits a draft on its version and refuses a stale save", async () => {
        const userId = owner();
        const brief = await briefService.create(userId, { text: good });

        const updated = await briefService.update(userId, brief.id, {
            version: 1,
            text: `${good} Payments can wait for phase two.`,
        });
        expect(updated.version).toBe(2);
        expect(updated.wordCount).toBeGreaterThan(brief.wordCount);

        await expect(
            briefService.update(userId, brief.id, { version: 1, text: good }),
        ).rejects.toMatchObject({ httpStatus: 409 });
    });

    it("submitting clears the purge date and freezes the brief", async () => {
        const userId = owner();
        const brief = await briefService.create(userId, { text: good });

        const submitted = await briefService.submit(userId, brief.id, 1);
        expect(submitted).toMatchObject({ status: "submitted", purgeAfter: null });
        expect(submitted.submittedAt).not.toBeNull();

        await expect(
            briefService.update(userId, brief.id, { version: submitted.version, text: good }),
        ).rejects.toMatchObject({ httpStatus: 412 });
        await expect(briefService.remove(userId, brief.id)).rejects.toMatchObject({
            httpStatus: 412,
        });
        await expect(
            briefService.submit(userId, brief.id, submitted.version),
        ).rejects.toMatchObject({ httpStatus: 409 });
    });

    it("deletes an abandoned draft after 12 months but never a submitted brief", async () => {
        const userId = owner();
        const draft = await briefService.create(userId, { text: good });
        const kept = await briefService.create(userId, { text: `${good} Keep this one.` });
        await briefService.submit(userId, kept.id, 1);

        const afterAYear = new Date(Date.now() + (brief_draft_retention_days + 1) * 86_400_000);
        expect(await briefService.purgeAbandoned(afterAYear)).toBe(1);

        const rows = await BriefModel.find().exec();
        expect(rows.map((row) => row._id.toString())).toEqual([kept.id]);
        expect(await BriefModel.exists({ _id: draft.id })).toBeNull();
    });

    it("anonymises on erasure: the text stays, the owner link goes (DS-11)", async () => {
        const userId = owner();
        const brief = await briefService.create(userId, { text: good });
        await briefService.submit(userId, brief.id, 1);
        const draft = await briefService.create(userId, { text: `${good} Second one.` });

        const anonymised = await briefService.eraseStep(userId, new Date());
        expect(anonymised).toBe(2);

        const rows = await BriefModel.find().exec();
        for (const row of rows) {
            expect(row.userId).toBeNull();
            expect(row.anonymisedAt).not.toBeNull();
        }
        expect(rows.map((row) => row.text).sort()).toEqual([good, `${good} Second one.`].sort());
        // The draft's purge date was brought forward, so the sweep removes it soon.
        const swept = await briefService.purgeAbandoned(new Date(Date.now() + 1_000));
        expect(swept).toBe(1);
        expect(await BriefModel.exists({ _id: draft.id })).toBeNull();
        expect(await BriefModel.exists({ _id: brief.id })).not.toBeNull();
    });

    it("caps open drafts so one account cannot fill the collection", async () => {
        const userId = owner();
        for (let index = 0; index < 20; index += 1) {
            await briefService.create(userId, { text: `${good} ${index}` });
        }
        await expect(briefService.create(userId, { text: good })).rejects.toMatchObject({
            name: "ValidationError",
        });
    });
});
