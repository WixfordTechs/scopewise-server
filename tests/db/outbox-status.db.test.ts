import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { outbox_collection } from "@shared/outbox/outbox.constants.js";
import { registered_mail_event_types } from "@modules/notifications/mail-event-types.js";
import {
    collectOutboxStatus,
    default_limit,
    max_limit,
    renderOutboxStatus,
} from "../../scripts/outbox-status.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Real-MongoDB coverage for `scripts/outbox-status.ts`.
 *
 * Seeding uses the native driver with explicit timestamps + payloads so the
 * fixture can contain exactly what the tool must never print (recipients,
 * OTPs, tokens, aggregate ids). The tool itself is only ever exercised through
 * `collectOutboxStatus`, and the last test proves that it performs no writes.
 */

const verification = "user.verification_code.requested";
const unregistered = "legacy.unknown_event";

// Filter tests use a real registered type.
const filterType = verification;

let cleanup: () => Promise<void>;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("outbox-status");
    await OutboxModel.init();
});

beforeEach(async () => {
    await OutboxModel.deleteMany({});
});

afterAll(async () => {
    await cleanup();
});

interface SeedRow {
    readonly eventId: string;
    readonly type: string;
    readonly status: "pending" | "processing" | "delivered" | "failed";
    readonly attempts?: number;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly lastError?: string;
}

const seed = async (rows: readonly SeedRow[]): Promise<void> => {
    const collection = mongoose.connection.collection(outbox_collection);
    await collection.insertMany(
        rows.map((row) => ({
            eventId: row.eventId,
            aggregateType: "user",
            // Sensitive fixture data the tool must never surface.
            aggregateId: "user_65f000000000000000000001",
            type: row.type,
            payload: {
                to: "customer@example.test",
                sealedCode: "sealed-secret-value",
                code: "123456",
                token: "plain-token-value",
            },
            status: row.status,
            attempts: row.attempts ?? 0,
            nextAttemptAt: new Date(row.createdAt),
            ...(row.lastError !== undefined && { lastError: row.lastError }),
            createdAt: new Date(row.createdAt),
            updatedAt: new Date(row.updatedAt),
        })),
    );
};

const seedBaseline = async (): Promise<void> => {
    await seed([
        // Pending, registered: 2 verification + 1 password reset.
        {
            eventId: "e-p1",
            type: verification,
            status: "pending",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
            eventId: "e-p2",
            type: verification,
            status: "pending",
            createdAt: "2026-01-01T00:01:00.000Z",
            updatedAt: "2026-01-01T00:01:00.000Z",
        },
        {
            eventId: "e-p3",
            type: "user.password_reset.requested",
            status: "pending",
            createdAt: "2026-01-01T00:02:00.000Z",
            updatedAt: "2026-01-01T00:02:00.000Z",
        },
        // Pending with no registered handler.
        {
            eventId: "e-u1",
            type: unregistered,
            status: "pending",
            createdAt: "2026-01-01T00:03:00.000Z",
            updatedAt: "2026-01-01T00:03:00.000Z",
        },
        // In flight (claimed) — not backlog.
        {
            eventId: "e-pr",
            type: verification,
            status: "processing",
            createdAt: "2026-01-01T00:04:00.000Z",
            updatedAt: "2026-01-01T00:04:00.000Z",
        },
        // Delivered — neither backlog nor dead letter.
        {
            eventId: "e-d1",
            type: verification,
            status: "delivered",
            createdAt: "2026-01-01T00:05:00.000Z",
            updatedAt: "2026-01-01T00:05:00.000Z",
        },
        // Dead letters (status=failed), oldest first in this fixture.
        {
            eventId: "e-f1",
            type: "user.data_export.requested",
            status: "failed",
            attempts: 5,
            createdAt: "2026-01-01T00:06:00.000Z",
            updatedAt: "2026-01-01T00:06:00.000Z",
            lastError: "smtp timeout for customer@example.test token=plain-token-value",
        },
        {
            eventId: "e-f2",
            type: "user.data_export.requested",
            status: "failed",
            attempts: 5,
            createdAt: "2026-01-01T00:07:00.000Z",
            updatedAt: "2026-01-01T00:07:00.000Z",
            lastError: "provider rejected message",
        },
        {
            eventId: "e-f3",
            type: "user.password_reset.requested",
            status: "failed",
            attempts: 5,
            createdAt: "2026-01-01T00:08:00.000Z",
            updatedAt: "2026-01-01T00:08:00.000Z",
        },
    ]);
};

const collect = (options: { limit?: number; type?: string } = {}) =>
    collectOutboxStatus({
        limit: options.limit ?? default_limit,
        ...(options.type && { type: options.type }),
    });

describe("outbox-status queries (read-only)", () => {
    it("groups pending backlog by registered type and reports the total", async () => {
        await seedBaseline();
        const report = await collect();

        expect(report.pending.total).toBe(4); // 3 registered + 1 unhandled
        // Registered types are always listed (zeros included), sorted by type.
        const sorted = [...registered_mail_event_types].sort();
        expect(report.pending.byType.map((row) => row.type)).toEqual(sorted);
        expect(report.pending.byType).toContainEqual({ type: verification, count: 2 });
        expect(report.pending.byType).toContainEqual({
            type: "user.password_reset.requested",
            count: 1,
        });
        expect(report.pending.byType).toContainEqual({ type: "staff.invite.requested", count: 0 });
    });

    it("counts unhandled pending rows against the registered handler list", async () => {
        await seedBaseline();
        const report = await collect();

        expect(report.pending.unhandled).toBe(1);
        expect(report.pending.unhandledByType).toEqual([{ type: unregistered, count: 1 }]);
        expect(registered_mail_event_types).not.toContain(unregistered);
    });

    it("reports in-flight claims separately from backlog and dead letters", async () => {
        await seedBaseline();
        const report = await collect();

        expect(report.processingTotal).toBe(1);
        // Delivered rows are excluded from every count.
        expect(report.pending.total + report.processingTotal).toBe(5);
    });

    it("counts dead letters by type and lists newest-first with safe metadata only", async () => {
        await seedBaseline();
        const report = await collect();

        expect(report.deadLetters.total).toBe(3);
        expect(report.deadLetters.byType).toEqual([
            { type: "user.data_export.requested", count: 2 },
            { type: "user.password_reset.requested", count: 1 },
        ]);
        expect(report.deadLetters.preview.map((row) => row.createdAt)).toEqual([
            "2026-01-01T00:08:00.000Z",
            "2026-01-01T00:07:00.000Z",
            "2026-01-01T00:06:00.000Z",
        ]);
        expect(report.deadLetters.preview[0]).toEqual({
            type: "user.password_reset.requested",
            status: "failed",
            attempts: 5,
            createdAt: "2026-01-01T00:08:00.000Z",
            updatedAt: "2026-01-01T00:08:00.000Z",
            lastError: null,
        });
        expect(report.deadLetters.truncated).toBe(false);
    });

    it("enforces the dead-letter limit and reports truncation", async () => {
        await seedBaseline();
        const report = await collect({ limit: 1 });

        expect(report.deadLetters.preview).toHaveLength(1);
        expect(report.deadLetters.total).toBe(3);
        expect(report.deadLetters.truncated).toBe(true);
        expect(report.deadLetters.limit).toBe(1);
    });

    it("caps the accepted limit at the documented maximum", async () => {
        await seedBaseline();
        const report = await collect({ limit: max_limit });
        expect(report.deadLetters.limit).toBe(max_limit);
        expect(report.deadLetters.preview.length).toBeLessThanOrEqual(max_limit);
    });

    it("applies the event-type filter consistently to every section", async () => {
        await seedBaseline();
        const report = await collect({ type: filterType });

        expect(report.filter.type).toBe(filterType);
        expect(report.pending.total).toBe(2);
        expect(report.pending.byType).toEqual([{ type: filterType, count: 2 }]);
        expect(report.pending.unhandled).toBe(0);
        expect(report.processingTotal).toBe(1);
        expect(report.deadLetters.total).toBe(0);
        expect(report.deadLetters.preview).toHaveLength(0);
    });

    it("reports zeros and empty lists on an empty database", async () => {
        const report = await collect();

        expect(report.pending.total).toBe(0);
        expect(report.pending.unhandled).toBe(0);
        expect(report.processingTotal).toBe(0);
        expect(report.deadLetters.total).toBe(0);
        expect(report.deadLetters.preview).toEqual([]);
        // Registered types are still listed with zero counts (stable output).
        expect(report.pending.byType.every((row) => row.count === 0)).toBe(true);

        const text = renderOutboxStatus(report);
        expect(text).toContain("(none)");
    });

    it("never prints payloads, recipients, ids, codes or tokens", async () => {
        await seedBaseline();
        const report = await collect();
        const text = renderOutboxStatus(report);

        for (const secret of [
            "customer@example.test",
            "plain-token-value",
            "sealed-secret-value",
            "123456",
            "user_65f000000000000000000001",
            "payload",
            "aggregateId",
            // The stored error contained an email and a token: both masked.
            "token=plain-token-value",
        ]) {
            expect(text).not.toContain(secret);
        }
        expect(text).toContain("[redacted-email]");
    });

    it("is read-only: no driver write method is called and rows are unchanged", async () => {
        await seedBaseline();

        const nativeCollection = mongoose.connection.collection(outbox_collection);
        const prototype = Object.getPrototypeOf(nativeCollection) as Record<
            string,
            (...args: unknown[]) => unknown
        >;
        const writeMethods = [
            "insertOne",
            "insertMany",
            "updateOne",
            "updateMany",
            "replaceOne",
            "findOneAndUpdate",
            "findOneAndReplace",
            "findOneAndDelete",
            "deleteOne",
            "deleteMany",
            "bulkWrite",
            "drop",
            "createIndex",
            "createIndexes",
            "dropIndex",
            "dropIndexes",
            "rename",
            "initializeOrderedBulkOp",
            "initializeUnorderedBulkOp",
        ];
        const writeSpies = writeMethods
            .filter((name) => typeof prototype[name] === "function")
            .map((name) => vi.spyOn(prototype, name));

        // Reads are allowed, but only if they cannot write: no $out/$merge.
        const aggregateSpy = vi.spyOn(prototype, "aggregate");

        const before = await OutboxModel.find({}).sort({ eventId: 1 }).lean().exec();

        try {
            const report = await collect();
            renderOutboxStatus(report);
        } finally {
            for (const spy of writeSpies) spy.mockRestore();
        }

        for (const spy of writeSpies) {
            expect(spy, `${spy.getMockName()} must not be called`).not.toHaveBeenCalled();
        }
        for (const call of aggregateSpy.mock.calls as unknown as [Record<string, unknown>[]][]) {
            const pipeline = call[0] ?? [];
            for (const stage of pipeline) {
                expect(Object.keys(stage)).not.toContain("$out");
                expect(Object.keys(stage)).not.toContain("$merge");
            }
        }
        aggregateSpy.mockRestore();

        const after = await OutboxModel.find({}).sort({ eventId: 1 }).lean().exec();
        expect(after).toEqual(before);
        // Nothing was created beyond the fixture rows.
        expect(after).toHaveLength(9);
    });
});
