import { Types } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChangeRequestModel } from "@modules/delivery/models/change-request.model.js";
import { DisputeModel } from "@modules/delivery/models/dispute.model.js";
import { PayoutModel } from "@modules/money/models/payout.model.js";
import { changeRequestService } from "@modules/delivery/services/change-request.service.js";
import { disputeService } from "@modules/delivery/services/dispute.service.js";
import { moneyService } from "@modules/money/services/money.service.js";
import { connectIsolatedDb } from "./helpers.js";

/** Staff lists show the newest 200 and walk back with a cursor: no row repeats, none is skipped (N-DATA-01b). */
let cleanup: () => Promise<void>;
beforeAll(async () => {
    cleanup = await connectIsolatedDb("staff-pagination");
});
afterAll(async () => {
    await cleanup();
});

const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 60_000);

describe("older staff records", () => {
    it("pages change requests", async () => {
        await ChangeRequestModel.insertMany(
            Array.from({ length: 205 }, (_, n) => ({
                projectId: new Types.ObjectId(),
                raisedBy: "client",
                raisedById: new Types.ObjectId(),
                scopeVersion: 1,
                request: `Change number ${n}`,
                costMinor: 0,
                weeks: 0,
                createdAt: at(n),
            })),
            { timestamps: false },
        );
        const first = await changeRequestService.snapshot();
        expect(first.requests).toHaveLength(200);
        expect(first.next).toBeTruthy();
        const second = await changeRequestService.snapshot(undefined, first.next ?? undefined);
        expect(second.requests).toHaveLength(5);
        expect(second.next).toBeNull();
        const ids = new Set([...first.requests, ...second.requests].map((r) => r.id));
        expect(ids.size).toBe(205);
    });

    it("pages disputes", async () => {
        await DisputeModel.insertMany(
            Array.from({ length: 202 }, (_, n) => ({
                milestoneId: new Types.ObjectId(),
                projectId: new Types.ObjectId(),
                openedBy: "client",
                openedById: new Types.ObjectId(),
                status: "resolved",
                title: `Dispute number ${n}`,
                openedAt: at(n),
            })),
        );
        const first = await disputeService.snapshot();
        expect(first.disputes).toHaveLength(200);
        const second = await disputeService.snapshot(undefined, first.next ?? undefined);
        expect(second.disputes).toHaveLength(2);
        expect(second.next).toBeNull();
        expect(new Set([...first.disputes, ...second.disputes].map((d) => d.id)).size).toBe(202);
    });

    it("pages payouts and leaves the other lists alone", async () => {
        await PayoutModel.insertMany(
            Array.from({ length: 203 }, (_, n) => ({
                agencyId: new Types.ObjectId(),
                amountMinor: 100_000 + n,
                method: "bKash",
                accountName: "Studio",
                requestedAt: at(n),
            })),
        );
        const first = await moneyService.snapshot();
        expect(first.payouts).toHaveLength(200);
        expect(first.next.payouts).toBeTruthy();
        expect(first.next.funds).toBeNull();
        const second = await moneyService.snapshot(undefined, {
            list: "payouts",
            cursor: first.next.payouts!,
        });
        expect(second.payouts).toHaveLength(3);
        expect(second.next.payouts).toBeNull();
        expect(new Set([...first.payouts, ...second.payouts].map((p) => p.id)).size).toBe(203);
    });
});
