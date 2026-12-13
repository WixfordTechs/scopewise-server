import { Schema, model, type Types } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { money_fields } from "@shared/money/money.mongoose.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Proves the chosen storage shape: an integer minor-unit amount plus the
 * currency code, rejected by validation for floats and unknown currencies.
 *
 * The model lives in this test only — no product collection is introduced.
 */
interface MoneyProbeDoc {
    readonly _id: Types.ObjectId;
    label: string;
    total: { amount_minor: number; currency: string };
}

const schema = new Schema<MoneyProbeDoc>({
    label: { type: String, required: true },
    total: money_fields,
});

const MoneyProbe = model<MoneyProbeDoc>("MoneyProbe", schema, "money_probe");

let cleanup: () => Promise<void>;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("money");
    await MoneyProbe.init();
});

afterAll(async () => {
    await MoneyProbe.syncIndexes().catch(() => undefined);
    await cleanup();
});

describe("money persistence", () => {
    it("stores and reads back the exact integer minor units", async () => {
        const created = await MoneyProbe.create({
            label: "invoice",
            total: { amount_minor: 12_550, currency: "BDT" },
        });

        const found = await MoneyProbe.findById(created._id).lean();
        expect(found?.total).toEqual({ amount_minor: 12_550, currency: "BDT" });
        expect(Number.isInteger(found?.total.amount_minor)).toBe(true);
    });

    it("keeps large safe integers exact", async () => {
        const big = Number.MAX_SAFE_INTEGER;
        const created = await MoneyProbe.create({
            label: "big",
            total: { amount_minor: big, currency: "BDT" },
        });
        const found = await MoneyProbe.findById(created._id).lean();
        expect(found?.total.amount_minor).toBe(big);
    });

    it("rejects a float amount", async () => {
        await expect(
            MoneyProbe.create({ label: "float", total: { amount_minor: 10.5, currency: "BDT" } }),
        ).rejects.toThrow(/safe integer/);
    });

    it("rejects an unsupported currency", async () => {
        await expect(
            MoneyProbe.create({ label: "usd", total: { amount_minor: 100, currency: "USD" } }),
        ).rejects.toThrow(/currency/);
    });

    it("rejects a missing amount or currency", async () => {
        await expect(
            MoneyProbe.create({
                label: "missing",
                total: { currency: "BDT" } as unknown as MoneyProbeDoc["total"],
            }),
        ).rejects.toThrow();
    });
});
