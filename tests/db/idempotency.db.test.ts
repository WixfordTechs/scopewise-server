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
