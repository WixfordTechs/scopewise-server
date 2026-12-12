import { Schema, model, type Types } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BaseRepository } from "@repositories/base.repository.js";
import { withTransaction } from "@shared/database/transaction.js";
import { connectIsolatedDb } from "./helpers.js";

interface AccountDoc {
    _id: Types.ObjectId;
    name: string;
    balance: number;
}

const AccountModel = model<AccountDoc>(
    "TxTestAccount",
    new Schema<AccountDoc>({
        name: { type: String, required: true, unique: true },
        balance: { type: Number, required: true },
    }),
);

class AccountRepository extends BaseRepository<AccountDoc> {
    constructor() {
        super(AccountModel);
    }
}

const accounts = new AccountRepository();
let cleanup: () => Promise<void>;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("tx");
    await AccountModel.init();
});

afterAll(async () => {
    await cleanup();
});

describe("withTransaction", () => {
    it("returns the callback result and commits repository writes", async () => {
        const result = await withTransaction(async (session) => {
            await accounts.create({ name: "commit-a", balance: 10 }, { session });
            await accounts.createMany(
                [
                    { name: "commit-b", balance: 20 },
                    { name: "commit-c", balance: 30 },
                ],
                { session },
            );
            return "done";
        });

        expect(result).toBe("done");
        expect(await accounts.count({ name: /^commit-/ })).toBe(3);
    });

    it("aborts every repository write when the callback throws", async () => {
        await expect(
            withTransaction(async (session) => {
                await accounts.create({ name: "abort-a", balance: 1 }, { session });
                await accounts.updateMany({}, { $inc: { balance: 1 } }, { session });
                throw new Error("boom");
            }),
        ).rejects.toThrow("boom");

        expect(await accounts.exists({ name: "abort-a" })).toBe(false);
        expect((await accounts.findOne({ name: "commit-a" }))?.balance).toBe(10);
    });

    it("aborts earlier writes when a later write violates a unique index", async () => {
        await expect(
            withTransaction(async (session) => {
                await accounts.create({ name: "dup-first", balance: 1 }, { session });
                await accounts.create({ name: "commit-a", balance: 1 }, { session });
            }),
        ).rejects.toMatchObject({ code: 11000 });

        expect(await accounts.exists({ name: "dup-first" })).toBe(false);
    });

    it("lets reads inside the transaction see their own writes but hides them outside", async () => {
        await withTransaction(async (session) => {
            const created = await accounts.create({ name: "iso-a", balance: 5 }, { session });

            expect(await accounts.exists({ name: "iso-a" }, { session })).toBe(true);
            expect(await accounts.findById(created._id, undefined, { session })).not.toBeNull();
            expect(await accounts.exists({ name: "iso-a" })).toBe(false);
        });

        expect(await accounts.exists({ name: "iso-a" })).toBe(true);
    });

    it("applies update, delete and find helpers through the session", async () => {
        await withTransaction(async (session) => {
            const doc = await accounts.create({ name: "ops-a", balance: 1 }, { session });
            await accounts.updateById(doc._id, { $set: { balance: 9 } }, { session });
            const found = await accounts.findMany({ name: "ops-a" }, { session });
            expect(found.map((a) => a.balance)).toEqual([9]);
            expect(await accounts.count({ name: "ops-a" }, { session })).toBe(1);
            await accounts.deleteById(doc._id, { session });
            expect(await accounts.deleteMany({ name: "ops-a" }, { session })).toBe(0);
        });

        expect(await accounts.exists({ name: "ops-a" })).toBe(false);
    });
});
