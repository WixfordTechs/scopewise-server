import { Types } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { auditRepository } from "@shared/audit/audit.repository.js";
import {
    decodeCursor,
    encodeCursor,
    offsetMeta,
    resolveOffset,
    seekCondition,
    sortWithTiebreaker,
} from "@shared/http/pagination.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Proves the shared helpers against a real MongoDB: a cursor walk must visit
 * every row exactly once, even when many rows share the same timestamp (the
 * case the `_id` tie-breaker exists for).
 */
let cleanup: () => Promise<void>;

const total = 25;
/** Three rows per timestamp on purpose: ties are what break naive cursors. */
const base = new Date("2026-01-01T00:00:00.000Z");
const createdAtFor = (index: number): Date =>
    new Date(base.getTime() + Math.floor(index / 3) * 1_000);

beforeAll(async () => {
    cleanup = await connectIsolatedDb("pagination");
    await AuditEventModel.init();

    const inserted = await AuditEventModel.insertMany(
        Array.from({ length: total }, () => ({
            event: "staff.login_succeeded" as const,
            targetType: "staff" as const,
            targetId: new Types.ObjectId(),
            metadata: {},
        })),
    );

    // `createdAt` is managed by timestamps, so write it at collection level.
    await AuditEventModel.collection.bulkWrite(
        inserted.map((doc, index) => ({
            updateOne: {
                filter: { _id: doc._id },
                update: { $set: { createdAt: createdAtFor(index) } },
            },
        })),
    );
});

afterAll(async () => {
    await cleanup();
});

describe("cursor pagination against MongoDB", () => {
    it("walks every row exactly once, newest first", async () => {
        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;

        do {
            const before = cursor
                ? (() => {
                      const decoded = decodeCursor(cursor, ["t", "i"] as const);
                      expect(typeof decoded.t).toBe("number");
                      expect(typeof decoded.i).toBe("string");
                      return {
                          at: new Date(decoded.t as number),
                          id: new Types.ObjectId(decoded.i as string),
                      };
                  })()
                : undefined;

            const rows = await auditRepository.page({ before, limit: 7 });
            pages += 1;

            const hasNext = rows.length > 7;
            const page = hasNext ? rows.slice(0, 7) : rows;
            seen.push(...page.map((row) => row._id.toString()));

            cursor =
                hasNext && page.length > 0
                    ? encodeCursor({
                          t: page[page.length - 1]!.createdAt.getTime(),
                          i: page[page.length - 1]!._id.toString(),
                      })
                    : null;
        } while (cursor && pages < 10);

        expect(pages).toBe(4);
        expect(seen).toHaveLength(total);
        expect(new Set(seen).size).toBe(total);
    });

    it("orders ties deterministically", async () => {
        // `page()` fetches one extra row for `hasNext`; slice to the real page.
        const first = (await auditRepository.page({ limit: 10 })).slice(0, 10);
        const filter = seekCondition({
            field: "createdAt",
            direction: "desc",
            value: first[9]!.createdAt,
            id: first[9]!._id,
        });
        const next = await AuditEventModel.find(filter)
            .sort(sortWithTiebreaker("createdAt", "desc"))
            .limit(10)
            .lean();

        const ids = [...first, ...next].map((row) => row._id.toString());
        expect(new Set(ids).size).toBe(ids.length);
        expect(next.every((row) => row.createdAt <= first[9]!.createdAt)).toBe(true);
    });

    it("keeps offset paging consistent with the total", async () => {
        const meta = offsetMeta({ page: 1, limit: 10 }, total);
        expect(meta).toMatchObject({ total, totalPages: 3, hasNext: true });

        const { skip } = resolveOffset({ page: 3, limit: 10 });
        const rows = await AuditEventModel.find({})
            .sort(sortWithTiebreaker("createdAt", "desc"))
            .skip(skip)
            .limit(10)
            .lean();

        expect(rows).toHaveLength(total - skip);
    });
});
