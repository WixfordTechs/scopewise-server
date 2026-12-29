import { Types } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectIsolatedDb } from "./helpers.js";
import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { revenueService } from "@modules/money/services/revenue.service.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { outboxService } from "@shared/outbox/outbox.service.js";

let cleanup: () => Promise<void>;

const refId = () => new Types.ObjectId();

const ledgerEntry = (over: {
    txKey: string;
    line?: number;
    direction: "credit" | "debit";
    amountMinor: number;
    postedAt: Date;
}) => ({
    txKey: over.txKey,
    line: over.line ?? 0,
    account: "revenue_transaction" as const,
    direction: over.direction,
    amountMinor: over.amountMinor,
    currency: "BDT" as const,
    refType: "test",
    refId: refId(),
    partyId: null,
    stream: "transaction" as const,
    feeVersion: null,
    memo: `entry ${over.txKey}`,
    reversal: false,
    postedAt: over.postedAt,
});

beforeAll(async () => {
    cleanup = await connectIsolatedDb("resource-boundaries");
    await OutboxModel.init();
});

afterAll(async () => {
    await cleanup();
});

beforeEach(async () => {
    await OutboxModel.deleteMany({});
});

describe("revenue snapshot resource bounds", () => {
    it("aggregates six months of ledger lines in the database and pages the ledger list", async () => {
        const now = new Date("2026-12-20T00:00:00.000Z");
        const august = new Date("2026-08-10T00:00:00.000Z");
        const december = new Date("2026-12-02T00:00:00.000Z");
        const entries = [
            ledgerEntry({
                txKey: "revenue-boundary-credit",
                direction: "credit",
                amountMinor: 5_000,
                postedAt: august,
            }),
            ledgerEntry({
                txKey: "revenue-boundary-debit",
                direction: "debit",
                amountMinor: 1_200,
                postedAt: new Date("2026-08-15T00:00:00.000Z"),
            }),
            ...Array.from({ length: 60 }, (_, index) =>
                ledgerEntry({
                    txKey: `revenue-boundary-dec-${index}`,
                    direction: "credit",
                    amountMinor: 100,
                    postedAt: december,
                }),
            ),
        ];
        await LedgerEntryModel.create(entries);

        const view = await revenueService.snapshot(now);
        const transaction = view.streams.find((stream) => stream.key === "transaction");
        // Months are Jul..Dec 2026; August is index 1, December is index 5.
        expect(transaction?.values[1]).toBe(5_000 - 1_200);
        expect(transaction?.values[5]).toBe(6_000);
        // The list is bounded to the newest 50 lines even though 62 lines fall in the window.
        expect(view.ledger).toHaveLength(50);
        const times = view.ledger.map((row) => Date.parse(row.at));
        expect([...times].sort((a, b) => b - a)).toEqual(times);
    });
});

describe("outbox stuck-lease release bounds", () => {
    it("releases stuck rows in bounded batches and eventually drains the backlog", async () => {
        for (let index = 0; index < 5; index += 1) {
            await outboxService.enqueue({
                aggregateType: "test",
                aggregateId: `stuck-${index}`,
                type: "test.stuck-batch",
                payload: { index },
                dedupeKey: `stuck-batch-${index}`,
            });
        }
        const old = new Date(Date.now() - 11 * 60_000);
        await OutboxModel.updateMany(
            {},
            { $set: { status: "processing", claimedBy: "crashed-worker", claimedAt: old } },
        );

        expect((await outboxService.releaseStuck(new Date(), 2)).released).toBe(2);
        expect(await OutboxModel.countDocuments({ status: "processing" })).toBe(3);
        expect((await outboxService.releaseStuck(new Date(), 2)).released).toBe(2);
        expect(await OutboxModel.countDocuments({ status: "processing" })).toBe(1);
        expect((await outboxService.releaseStuck(new Date(), 2)).released).toBe(1);

        expect(await OutboxModel.countDocuments({ status: "processing" })).toBe(0);
        const rows = await OutboxModel.find({}).lean().exec();
        expect(rows).toHaveLength(5);
        expect(rows.every((row) => row.status === "pending" && row.attempts === 1)).toBe(true);
    });
});
