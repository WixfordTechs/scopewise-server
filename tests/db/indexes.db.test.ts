import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyIndexes, checkIndexes, hasGaps } from "@shared/database/indexes.js";
import { connectIsolatedDb } from "./helpers.js";

let cleanup: () => Promise<void>;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("indexes");
});

afterAll(async () => {
    await cleanup();
});

const forCollection = async (name: string) =>
    (await checkIndexes()).find((report) => report.collection === name);

describe("production index tooling", () => {
    it("creates every collection and index, and is safe to run twice", async () => {
        await mongoose.connection.dropDatabase();
        expect(hasGaps(await checkIndexes())).toBe(true);

        const first = await applyIndexes();
        expect(hasGaps(first)).toBe(false);
        expect(first.map((report) => report.collection)).toEqual(
            expect.arrayContaining([
                "users",
                "staff",
                "audit_events",
                "user_sessions",
                "staff_two_factor_challenges",
            ]),
        );
        expect(hasGaps(await applyIndexes())).toBe(false);
    });

    it("reports a dropped unique index, and puts it back", async () => {
        await applyIndexes();
        await mongoose.connection.collection("users").dropIndex("email_1");

        const report = await forCollection("users");
        expect(report?.missing).toContain("email_1");
        expect(hasGaps(await checkIndexes())).toBe(true);

        await applyIndexes();
        expect((await forCollection("users"))?.missing).toEqual([]);
        const emailIndex = (await mongoose.connection.collection("users").indexes()).find(
            (index) => index.name === "email_1",
        );
        expect(emailIndex?.unique).toBe(true);
    });

    it("declares the cursor tie-breaker indexes on the customer list and the audit list (R8-05)", async () => {
        await applyIndexes();
        const keys = async (collection: string) =>
            (await mongoose.connection.collection(collection).indexes()).map((index) => index.key);
        expect(await keys("users")).toContainEqual({ createdAt: 1, _id: 1 });
        expect(await keys("users")).toContainEqual({ status: 1, createdAt: 1, _id: 1 });
        expect(await keys("audit_events")).toContainEqual({ createdAt: -1, _id: -1 });
    });

    it("keeps an index it does not know about instead of dropping it", async () => {
        await applyIndexes();
        await mongoose.connection
            .collection("users")
            .createIndex({ phone: 1 }, { name: "manual_phone" });

        const report = await forCollection("users");
        expect(report?.extra).toContain("manual_phone");
        expect(hasGaps(await checkIndexes())).toBe(false);

        await applyIndexes();
        const names = (await mongoose.connection.collection("users").indexes()).map(
            (index) => index.name,
        );
        expect(names).toContain("manual_phone");
    });
});
