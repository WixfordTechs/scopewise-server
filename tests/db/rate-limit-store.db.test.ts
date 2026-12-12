import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoRateLimitStore } from "@shared/rate-limit/mongo-rate-limit.store.js";
import { RateLimitModel } from "@shared/rate-limit/rate-limit.model.js";
import { connectIsolatedDb } from "./helpers.js";

let cleanup: () => Promise<void>;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("ratelimit");
    await RateLimitModel.init();
});

afterAll(async () => {
    await cleanup();
});

const storeFor = (prefix: string, windowMs = 60_000): MongoRateLimitStore => {
    const store = new MongoRateLimitStore(prefix);
    store.init({ windowMs } as never);
    return store;
};

describe("MongoRateLimitStore", () => {
    it("counts hits within a window and keeps the original reset time", async () => {
        const store = storeFor("count");
        const first = await store.increment("ip-1");
        const second = await store.increment("ip-1");

        expect(first.totalHits).toBe(1);
        expect(second.totalHits).toBe(2);
        expect(second.resetTime?.getTime()).toBe(first.resetTime?.getTime());
    });

    it("never loses hits under concurrent increments", async () => {
        const store = storeFor("race");
        const results = await Promise.all(Array.from({ length: 25 }, () => store.increment("k")));

        expect(Math.max(...results.map((r) => r.totalHits))).toBe(25);
        expect((await store.get("k"))?.totalHits).toBe(25);
    });

    it("starts a new window once the previous one has expired", async () => {
        const store = storeFor("expire", 50);
        await store.increment("k");
        await store.increment("k");
        await new Promise((resolve) => setTimeout(resolve, 80));

        expect((await store.increment("k")).totalHits).toBe(1);
    });

    it("isolates keys by prefix and by key", async () => {
        const a = storeFor("iso-a");
        const b = storeFor("iso-b");
        await a.increment("k");
        await a.increment("k");

        expect((await b.increment("k")).totalHits).toBe(1);
        expect((await a.increment("other")).totalHits).toBe(1);
    });

    it("decrements without going below zero and resets a key", async () => {
        const store = storeFor("dec");
        await store.increment("k");
        await store.decrement("k");
        await store.decrement("k");
        expect((await store.get("k"))?.totalHits).toBe(0);

        await store.increment("k");
        await store.resetKey("k");
        expect(await store.get("k")).toBeUndefined();
    });

    it("resetAll clears only its own prefix", async () => {
        const mine = storeFor("all.mine");
        const other = storeFor("all.other");
        await mine.increment("k");
        await other.increment("k");

        await mine.resetAll();

        expect(await mine.get("k")).toBeUndefined();
        expect((await other.get("k"))?.totalHits).toBe(1);
    });

    it("declares a TTL index on resetAt", async () => {
        const indexes = await RateLimitModel.collection.indexes();
        expect(indexes.some((i) => i.key.resetAt === 1 && i.expireAfterSeconds === 0)).toBe(true);
    });
});
