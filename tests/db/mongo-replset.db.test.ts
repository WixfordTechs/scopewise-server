import mongoose, { Schema, model } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BaseRepository } from "@repositories/base.repository.js";
import { InvalidIdError } from "@shared/errors/app.error.js";
import { MediaRepository } from "@modules/media/repositories/media.repository.js";
import { MediaModel, type MediaDoc } from "@modules/media/models/media.model.js";
import { connectIsolatedDb } from "./helpers.js";

interface LedgerDoc {
    account: string;
    balance: number;
}
const ledgerSchema = new Schema<LedgerDoc>({
    account: { type: String, required: true, unique: true },
    balance: { type: Number, required: true },
});
const LedgerModel = model<LedgerDoc>("DbTestLedger", ledgerSchema);
class LedgerRepository extends BaseRepository<LedgerDoc> {
    constructor() {
        super(LedgerModel);
    }
}

let cleanup: () => Promise<void>;
beforeAll(async () => {
    cleanup = await connectIsolatedDb("replset");
    await Promise.all([MediaModel.init(), LedgerModel.init()]);
});
afterAll(async () => {
    await cleanup();
});

const mediaInput = (publicId: string): Partial<MediaDoc> => ({
    publicId,
    url: `https://example.test/${publicId}.jpg`,
    scope: "avatars",
    resourceType: "image",
    format: "jpg",
    bytes: 10,
    width: 1,
    height: 1,
    status: "active",
});

describe("MongoDB topology", () => {
    it("is a replica set (transactions are supported)", async () => {
        const hello = await mongoose.connection.db?.admin().command({ hello: 1 });
        expect(hello?.setName).toEqual(expect.any(String));
        expect(hello?.isWritablePrimary).toBe(true);
    });
});

describe("BaseRepository against a real database", () => {
    const repo = new MediaRepository();

    it("creates, reads, updates and deletes", async () => {
        const created = await repo.create(mediaInput("crud-1"));
        expect(created.createdAt).toBeInstanceOf(Date);

        const found = await repo.findById(created._id);
        expect(found?.publicId).toBe("crud-1");

        const updated = await repo.updateById(created._id, { status: "deleting" });
        expect(updated?.status).toBe("deleting");

        expect(await repo.count({ publicId: "crud-1" })).toBe(1);
        expect(await repo.deleteById(created._id)).not.toBeNull();
        expect(await repo.exists({ publicId: "crud-1" })).toBe(false);
    });

    it("rejects a malformed id with InvalidIdError, not a driver cast error", async () => {
        await expect(repo.findById("not-an-id")).rejects.toBeInstanceOf(InvalidIdError);
    });

    it("enforces the unique index on publicId with a duplicate-key error (11000)", async () => {
        await repo.create(mediaInput("dup-1"));
        await expect(repo.create(mediaInput("dup-1"))).rejects.toMatchObject({ code: 11000 });
    });

    it("finds only tombstones older than the grace window, oldest first", async () => {
        const old = await repo.create({ ...mediaInput("tomb-old"), status: "deleting" });
        await repo.create({ ...mediaInput("tomb-new"), status: "deleting" });
        await repo.create(mediaInput("tomb-active"));
        // updatedAt is managed by Mongoose timestamps; backdate through the driver.
        await MediaModel.collection.updateOne(
            { _id: old._id },
            { $set: { updatedAt: new Date(Date.now() - 3_600_000) } },
        );
        const pending = await repo.findPendingDeletions(new Date(Date.now() - 60_000));
        expect(pending.map((d) => d.publicId)).toEqual(["tomb-old"]);
    });
});

describe("transactions", () => {
    const ledger = new LedgerRepository();

    it("commits all writes when the callback succeeds", async () => {
        await mongoose.connection.transaction(async (session) => {
            await LedgerModel.create([{ account: "tx-a", balance: 100 }], { session });
            await LedgerModel.create([{ account: "tx-b", balance: 50 }], { session });
        });
        expect(await ledger.count({ account: { $in: ["tx-a", "tx-b"] } })).toBe(2);
    });

    it("rolls back every write when the callback throws", async () => {
        await expect(
            mongoose.connection.transaction(async (session) => {
                await LedgerModel.create([{ account: "rb-a", balance: 1 }], { session });
                throw new Error("boom");
            }),
        ).rejects.toThrow("boom");
        expect(await ledger.exists({ account: "rb-a" })).toBe(false);
    });

    it("rolls back earlier writes when a later write violates a unique index", async () => {
        await ledger.create({ account: "uniq", balance: 1 });
        await expect(
            mongoose.connection.transaction(async (session) => {
                await LedgerModel.create([{ account: "uniq-first", balance: 1 }], { session });
                await LedgerModel.create([{ account: "uniq", balance: 2 }], { session });
            }),
        ).rejects.toMatchObject({ code: 11000 });
        expect(await ledger.exists({ account: "uniq-first" })).toBe(false);
    });

    it("isolates uncommitted writes from readers outside the transaction", async () => {
        const session = await mongoose.connection.startSession();
        try {
            session.startTransaction();
            await LedgerModel.create([{ account: "iso", balance: 1 }], { session });
            expect(await ledger.exists({ account: "iso" })).toBe(false);
            await session.commitTransaction();
        } finally {
            await session.endSession();
        }
        expect(await ledger.exists({ account: "iso" })).toBe(true);
    });
});
