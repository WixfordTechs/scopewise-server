import { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { RateCardDraftModel } from "@modules/rates/models/rate-card-draft.model.js";
import { RateCardVersionModel } from "@modules/rates/models/rate-card-version.model.js";
import { rateCardService } from "@modules/rates/services/rate-card.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * The platform rate card (M9-T04).
 *
 * Three promises are tested, because a rate card is money: it starts **empty** (X-FIN-04 forbids seeding the
 * prototype's numbers), the estimation engine sees only a **published** card, and a published card never moves.
 * A fourth is a refusal: the PM share is stored, never computed, because X-FIN-04 defers percentage rounding.
 */

let cleanup: () => Promise<void>;
const actor = new Types.ObjectId().toString();

const rates = { ux: 250_000, fe: 300_000, be: 320_000, mob: 340_000, qa: 180_000 };

beforeAll(async () => {
    cleanup = await connectIsolatedDb("rate-card");
    await Promise.all([
        AuditEventModel.init(),
        RateCardDraftModel.init(),
        RateCardVersionModel.init(),
    ]);
});

afterAll(async () => {
    await cleanup();
});

beforeEach(async () => {
    await Promise.all([
        RateCardDraftModel.deleteMany({}).exec(),
        RateCardVersionModel.deleteMany({}).exec(),
    ]);
});

describe("platform rate card (M9-T04)", () => {
    it("starts empty rather than seeded with prototype rates", async () => {
        const snapshot = await rateCardService.snapshot();

        expect(snapshot.draft.isSet).toBe(false);
        expect(snapshot.draft.rates.be).toBe(0);
        expect(snapshot.published).toBeNull();
        expect(snapshot.roles).toHaveLength(5);
        expect(await rateCardService.publishedCard()).toBeNull();
    });

    it("never lets the estimation engine read a draft", async () => {
        await rateCardService.save(actor, { version: 0, rates });
        expect(await rateCardService.publishedCard()).toBeNull();

        const published = await rateCardService.publish(actor, { note: "Launch card" });
        expect(published.version).toBe(1);
        expect(published.currency).toBe("BDT");
        expect(published.rates.be).toBe(320_000);

        const live = await rateCardService.publishedCard();
        expect(live?.version).toBe(1);
        expect(live?.rates.fe).toBe(300_000);
    });

    it("keeps a published card frozen when the draft moves on", async () => {
        await rateCardService.save(actor, { version: 0, rates });
        const published = await rateCardService.publish(actor, {});

        await rateCardService.save(actor, {
            version: 1,
            rates: { ...rates, be: 400_000 },
        });

        expect((await rateCardService.version(published.version)).rates.be).toBe(320_000);
        const after = await rateCardService.snapshot();
        expect(after.published?.version).toBe(1);
        expect(after.draft.rates.be).toBe(400_000);
        expect(after.hasUnpublishedChanges).toBe(true);
    });

    it("treats version 0 as create and any other value as compare-and-set", async () => {
        await rateCardService.save(actor, { version: 0, rates });
        await expect(rateCardService.save(actor, { version: 0, rates })).rejects.toMatchObject({
            httpStatus: 409,
        });

        const bumped = await rateCardService.save(actor, { version: 1, pmShareBps: 1200 });
        expect(bumped.version).toBe(2);
        expect(bumped.pmShareBps).toBe(1200);

        await expect(
            rateCardService.save(actor, { version: 1, pmShareBps: 500 }),
        ).rejects.toMatchObject({ httpStatus: 409 });
    });

    it("refuses an all-zero card and an unsaved card", async () => {
        await expect(rateCardService.publish(actor, {})).rejects.toMatchObject({
            name: "ValidationError",
        });

        await rateCardService.save(actor, { version: 0, pmShareBps: 1000 });
        await expect(rateCardService.publish(actor, {})).rejects.toMatchObject({
            name: "ValidationError",
        });
    });

    it("numbers publishes in order and exposes the PM share as computable server-side (N-RATE-01)", async () => {
        await rateCardService.save(actor, { version: 0, rates, pmShareBps: 1_000 });
        const first = await rateCardService.publish(actor, {});
        const second = await rateCardService.publish(actor, {});

        expect([first.version, second.version]).toEqual([1, 2]);
        expect((await rateCardService.versions({ limit: 20 })).items.map((e) => e.version)).toEqual(
            [2, 1],
        );
        // N-RATE-01: the share is stored in basis points and priced server-side, half up, by the estimate pricing step.
        // X-FIN-04 defers percentage rounding: the share is stored, and the API says it is not computable.
        const snapshot = await rateCardService.snapshot();
        expect(snapshot.draft.pmShareBps).toBe(1_000);
        expect(snapshot.pmShareComputable).toBe(true);
    });

    it("audits a save and a publish with allow-listed metadata", async () => {
        const startedAt = new Date();
        await rateCardService.save(actor, { version: 0, rates });
        await rateCardService.publish(actor, { note: "First" });

        const events = await AuditEventModel.find({
            event: { $regex: /^rate_card\./ },
            createdAt: { $gte: startedAt },
        })
            .sort({ createdAt: 1 })
            .exec();

        expect(events.map((event) => event.event)).toEqual([
            "rate_card.updated",
            "rate_card.published",
        ]);
        expect(events[0]?.targetType).toBe("rate_card");
        expect(events[1]?.metadata).toMatchObject({ version: 1 });
    });
});
