import { Types } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Schema, model } from "mongoose";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import {
    IdempotencyService,
    fingerprintPayload,
    idempotencyService,
    type IdempotencyScope,
} from "@shared/idempotency/idempotency.service.js";
import { connectIsolatedDb } from "./helpers.js";

let cleanup: () => Promise<void>;

interface WidgetDoc {
    name?: string;
}

const widgetSchema = new Schema<WidgetDoc>({ name: String }, { collection: "idem_widgets" });
const WidgetModel = model<WidgetDoc>("IdempotencyTestWidget", widgetSchema);

beforeAll(async () => {
    cleanup = await connectIsolatedDb("idempotency-infra");
    await Promise.all([IdempotencyModel.init(), WidgetModel.init()]);
});

afterAll(async () => {
    await cleanup();
});

const scope = (key: string, actorId = "actor-1"): IdempotencyScope => ({
    actorType: "user",
    actorId,
    operationId: "widget.create",
    apiVersion: "v1",
    key,
});

describe("idempotency infrastructure (M2-T05, semantics pending approval)", () => {
    it("fingerprints canonically regardless of key order, without storing raw payloads", async () => {
        const a = fingerprintPayload({ b: 1, a: { d: 4, c: 3 } });
        const b = fingerprintPayload({ a: { c: 3, d: 4 }, b: 1 });
        expect(a).toBe(b);
        expect(a).not.toContain("secret");
    });

    it("claims exactly once under concurrency", async () => {
        const s = scope("concurrent-1");
        const results = await Promise.all(
            Array.from({ length: 8 }, () => idempotencyService.claim(s, { name: "x" })),
        );
        const claimed = results.filter((r) => r.kind === "claimed");
        expect(claimed).toHaveLength(1);
        for (const r of results) {
            expect(["claimed", "in_progress"]).toContain(r.kind);
        }
    });

    it("replays a completed response for same key + same payload", async () => {
        const s = scope("replay-1");
        const first = await idempotencyService.claim(s, { name: "y" });
        expect(first.kind).toBe("claimed");
        if (first.kind !== "claimed") return;
        await idempotencyService.complete(first.recordId, {
            status: 201,
            body: JSON.stringify({ id: "w1" }),
        });

        const again = await idempotencyService.claim(s, { name: "y" });
        expect(again).toEqual({ kind: "replay", status: 201, body: JSON.stringify({ id: "w1" }) });
    });

    it("detects same key + different payload as mismatch", async () => {
        const s = scope("mismatch-1");
        await idempotencyService.claim(s, { name: "a" });
        const again = await idempotencyService.claim(s, { name: "b" });
        expect(again.kind).toBe("payload_mismatch");
    });

    it("scopes keys per actor — same key for another actor is independent", async () => {
        const a = await idempotencyService.claim(scope("shared-key", "actor-a"), { n: 1 });
        const b = await idempotencyService.claim(scope("shared-key", "actor-b"), { n: 1 });
        expect(a.kind).toBe("claimed");
        expect(b.kind).toBe("claimed");
    });

    it("replaces an expired-but-not-deleted record atomically (one winner)", async () => {
        const s = scope("expired-1");
        const past = new Date(Date.now() - 60_000);
        await IdempotencyModel.create({
            ...s,
            payloadHash: fingerprintPayload({ name: "old" }),
            status: "completed",
            responseStatus: 200,
            responseBody: "{}",
            expiresAt: past,
        });

        const claims = await Promise.all([
            idempotencyService.claim(s, { name: "new" }),
            idempotencyService.claim(s, { name: "new" }),
            idempotencyService.claim(s, { name: "new" }),
        ]);
        expect(claims.filter((c) => c.kind === "claimed")).toHaveLength(1);

        const stored = await idempotencyService.find(s);
        expect(stored?.payloadHash).toBe(fingerprintPayload({ name: "new" }));
        expect(stored?.status).toBe("processing");
    });

    it("fingerprints an absent body deterministically", () => {
        const a = fingerprintPayload(undefined);
        expect(a).toMatch(/^[a-f0-9]{64}$/);
        expect(fingerprintPayload(undefined)).toBe(a);
        expect(fingerprintPayload({})).toMatch(/^[a-f0-9]{64}$/);
        expect(fingerprintPayload({})).not.toBe(a);
    });

    it("lets a failed key retry with the same payload, but not with a different one", async () => {
        const s = scope("failed-retry");
        const first = await idempotencyService.claim(s, { name: "f" });
        expect(first.kind).toBe("claimed");
        if (first.kind !== "claimed") return;
        await idempotencyService.fail(first.recordId, first.claimId);

        // Same payload: the retry takes the failed record over.
        const retry = await idempotencyService.claim(s, { name: "f" });
        expect(retry.kind).toBe("claimed");
        if (retry.kind !== "claimed") return;
        expect(retry.claimId).not.toBe(first.claimId);

        await idempotencyService.complete(
            retry.recordId,
            { status: 200, body: "ok" },
            retry.claimId,
        );
        expect(await idempotencyService.claim(s, { name: "f" })).toEqual({
            kind: "replay",
            status: 200,
            body: "ok",
        });

        // A different payload after a failure is key reuse, not a retry.
        const other = scope("failed-other-payload");
        const otherFirst = await idempotencyService.claim(other, { name: "a" });
        if (otherFirst.kind !== "claimed") throw new Error("expected a claim");
        await idempotencyService.fail(otherFirst.recordId, otherFirst.claimId);
        expect((await idempotencyService.claim(other, { name: "b" })).kind).toBe(
            "payload_mismatch",
        );
    });

    it("takes over a failed record atomically under concurrency", async () => {
        const s = scope("failed-concurrent");
        const first = await idempotencyService.claim(s, { name: "c" });
        if (first.kind !== "claimed") throw new Error("expected a claim");
        await idempotencyService.fail(first.recordId, first.claimId);

        const claims = await Promise.all(
            Array.from({ length: 5 }, () => idempotencyService.claim(s, { name: "c" })),
        );
        expect(claims.filter((c) => c.kind === "claimed")).toHaveLength(1);
        for (const claim of claims) {
            expect(["claimed", "in_progress"]).toContain(claim.kind);
        }
    });

    it("clears the stored response when an expired record is replaced", async () => {
        const s = scope("expired-response");
        const first = await idempotencyService.claim(s, { name: "x" }, { retentionMs: 1_000 });
        if (first.kind !== "claimed") throw new Error("expected a claim");
        await idempotencyService.complete(
            first.recordId,
            { status: 201, body: JSON.stringify({ secret: "old-response" }) },
            first.claimId,
        );

        // Force expiry without waiting for the TTL monitor.
        await IdempotencyModel.updateOne(
            { _id: first.recordId },
            { $set: { expiresAt: new Date(Date.now() - 1_000) } },
        ).exec();

        const reused = await idempotencyService.claim(s, { name: "x" });
        expect(reused.kind).toBe("claimed");

        // The previous response must not outlive its retention window.
        const stored = await idempotencyService.find(s);
        expect(stored?.status).toBe("processing");
        expect(stored?.responseStatus).toBeUndefined();
        expect(stored?.responseBody).toBeUndefined();
    });

    it("rejects completion from a claim whose record was taken over", async () => {
        const s = scope("stale-claim");
        const first = await idempotencyService.claim(s, { name: "s" });
        if (first.kind !== "claimed") throw new Error("expected a claim");

        await IdempotencyModel.updateOne(
            { _id: first.recordId },
            { $set: { expiresAt: new Date(Date.now() - 1_000) } },
        ).exec();

        const second = await idempotencyService.claim(s, { name: "s" });
        expect(second.kind).toBe("claimed");
        if (second.kind !== "claimed") return;
        expect(second.recordId).toBe(first.recordId);

        // The stale claimant cannot write the newer claimant's outcome.
        const stale = await idempotencyService.complete(
            first.recordId,
            { status: 200, body: JSON.stringify({ stale: true }) },
            first.claimId,
        );
        expect(stale).toBe(false);
        const stored = await idempotencyService.find(s);
        expect(stored?.status).toBe("processing");
        expect(stored?.responseBody).toBeUndefined();

        // The current claimant completes normally.
        expect(
            await idempotencyService.complete(
                second.recordId,
                { status: 200, body: JSON.stringify({ fresh: true }) },
                second.claimId,
            ),
        ).toBe(true);
        expect(await idempotencyService.claim(s, { name: "s" })).toEqual({
            kind: "replay",
            status: 200,
            body: JSON.stringify({ fresh: true }),
        });
    });

    it("does not re-complete an already completed record", async () => {
        const s = scope("complete-twice");
        const first = await idempotencyService.claim(s, { name: "d" });
        if (first.kind !== "claimed") throw new Error("expected a claim");
        expect(
            await idempotencyService.complete(first.recordId, { status: 200 }, first.claimId),
        ).toBe(true);
        expect(
            await idempotencyService.complete(first.recordId, { status: 500 }, first.claimId),
        ).toBe(false);
        expect((await idempotencyService.find(s))?.responseStatus).toBe(200);
    });

    it("claimInTransaction commits business write + record together, rolls back both on error", async () => {
        const s = scope("tx-1");
        const service = new IdempotencyService();

        const ok = await service.claimInTransaction(s, { name: "tx" }, async (session) => {
            const created = await WidgetModel.create([{ name: "tx" }], { session });
            const doc = Array.isArray(created) ? created[0] : created;
            return doc?._id.toString() ?? "";
        });
        expect(ok.kind).toBe("executed");
        expect(await WidgetModel.countDocuments({ name: "tx" }).exec()).toBe(1);

        const failingScope = scope("tx-2");
        await expect(
            service.claimInTransaction(failingScope, { name: "boom" }, async (session) => {
                await WidgetModel.create([{ name: "boom" }], { session });
                throw new Error("business failed");
            }),
        ).rejects.toThrow("business failed");
        expect(await WidgetModel.countDocuments({ name: "boom" }).exec()).toBe(0);
        expect(await idempotencyService.find(failingScope)).toBeNull();
        expect(new Types.ObjectId().toString()).toHaveLength(24);
    });
});
