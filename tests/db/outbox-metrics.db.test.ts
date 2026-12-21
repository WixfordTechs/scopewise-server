import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import {
    OutboxHandlers,
    outboxService,
    outbox_max_attempts,
} from "@shared/outbox/outbox.service.js";
import { makeOutboxJob } from "@shared/outbox/outbox.worker.js";
import { connectIsolatedDb } from "./helpers.js";

let cleanup: () => Promise<void>;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("outbox-metrics");
    await OutboxModel.init();
});

beforeEach(async () => {
    await OutboxModel.deleteMany({});
});

afterAll(async () => {
    await cleanup();
});

const metricValue = async (name: string, labels: Record<string, string> = {}): Promise<number> => {
    const text = await MetricsRegistry.get().render();
    for (const line of text.split("\n")) {
        if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) continue;
        if (Object.entries(labels).every(([key, value]) => line.includes(`${key}="${value}"`))) {
            return Number(line.trim().split(/\s+/).pop());
        }
    }
    return 0;
};

const enqueue = (type: string, dedupeKey: string) =>
    outboxService.enqueue({
        aggregateType: "test",
        aggregateId: dedupeKey,
        type,
        dedupeKey,
        // Payload deliberately contains recipient + credential-shaped values:
        // neither may ever appear in a metric label or name.
        payload: { to: "customer@example.test", resetToken: "secret-reset-token-value" },
    });

const runTick = async (handlers: OutboxHandlers): Promise<void> => {
    await makeOutboxJob(60_000, handlers).run({ signal: new AbortController().signal, attempt: 1 });
};

describe("outbox delivery metric correctness (M2-T10)", () => {
    it("counts one delivered outcome per recorded delivery, and none on an empty tick", async () => {
        const handlers = new OutboxHandlers();
        handlers.register("metrics.deliver", async () => undefined);
        await enqueue("metrics.deliver", "deliver-1");

        const before = await metricValue("outbox_deliveries_total", {
            type: "metrics.deliver",
            outcome: "delivered",
        });

        await runTick(handlers);
        const afterFirst = await metricValue("outbox_deliveries_total", {
            type: "metrics.deliver",
            outcome: "delivered",
        });
        expect(afterFirst - before).toBe(1);

        // Nothing pending any more: another tick must not invent a delivery.
        await runTick(handlers);
        expect(
            (await metricValue("outbox_deliveries_total", {
                type: "metrics.deliver",
                outcome: "delivered",
            })) - before,
        ).toBe(1);
    });

    it("separates retry from dead-letter and counts each recorded attempt once", async () => {
        const handlers = new OutboxHandlers();
        handlers.register("metrics.fail", async () => {
            throw new Error("smtp down");
        });
        const doc = await enqueue("metrics.fail", "fail-1");

        const retriesBefore = await metricValue("outbox_deliveries_total", {
            type: "metrics.fail",
            outcome: "retry",
        });
        const deadBefore = await metricValue("outbox_deliveries_total", {
            type: "metrics.fail",
            outcome: "dead_letter",
        });

        for (let attempt = 1; attempt <= outbox_max_attempts; attempt += 1) {
            await runTick(handlers);
            await OutboxModel.updateOne({ _id: doc._id }, { $set: { nextAttemptAt: new Date(0) } });
        }

        expect(
            (await metricValue("outbox_deliveries_total", {
                type: "metrics.fail",
                outcome: "retry",
            })) - retriesBefore,
        ).toBe(outbox_max_attempts - 1);
        expect(
            (await metricValue("outbox_deliveries_total", {
                type: "metrics.fail",
                outcome: "dead_letter",
            })) - deadBefore,
        ).toBe(1);

        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("failed");
    });

    it("never counts a delivery whose claim was lost as delivered or retried", async () => {
        const handlers = new OutboxHandlers();
        handlers.register("metrics.superseded", async (doc) => {
            // Simulate another worker reclaiming the row mid-delivery.
            await OutboxModel.updateOne(
                { _id: doc._id },
                { $set: { status: "pending", claimedBy: "reclaimer" } },
            );
        });
        await enqueue("metrics.superseded", "superseded-1");

        const before = {
            delivered: await metricValue("outbox_deliveries_total", {
                type: "metrics.superseded",
                outcome: "delivered",
            }),
            retry: await metricValue("outbox_deliveries_total", {
                type: "metrics.superseded",
                outcome: "retry",
            }),
            superseded: await metricValue("outbox_deliveries_total", {
                type: "metrics.superseded",
                outcome: "superseded",
            }),
        };

        await runTick(handlers);

        expect(
            (await metricValue("outbox_deliveries_total", {
                type: "metrics.superseded",
                outcome: "delivered",
            })) - before.delivered,
        ).toBe(0);
        expect(
            (await metricValue("outbox_deliveries_total", {
                type: "metrics.superseded",
                outcome: "retry",
            })) - before.retry,
        ).toBe(0);
        expect(
            (await metricValue("outbox_deliveries_total", {
                type: "metrics.superseded",
                outcome: "superseded",
            })) - before.superseded,
        ).toBe(1);

        // The lost claim is left untouched, not overwritten as delivered.
        const stored = await OutboxModel.findOne({ type: "metrics.superseded" }).exec();
        expect(stored?.status).toBe("pending");
    });

    it("does not count a failure whose claim was lost", async () => {
        const before = await metricValue("outbox_deliveries_total", {
            type: "metrics.fail-superseded",
            outcome: "retry",
        });
        const handlers = new OutboxHandlers();
        handlers.register("metrics.fail-superseded", async (doc) => {
            await OutboxModel.updateOne(
                { _id: doc._id },
                { $set: { status: "pending", claimedBy: "reclaimer" } },
            );
            throw new Error("handler failed after the claim was gone");
        });
        await enqueue("metrics.fail-superseded", "fail-superseded-1");

        await runTick(handlers);

        expect(
            (await metricValue("outbox_deliveries_total", {
                type: "metrics.fail-superseded",
                outcome: "retry",
            })) - before,
        ).toBe(0);
    });

    it("counts a stuck-lease release that dead-letters as dead_letter", async () => {
        const handlers = new OutboxHandlers();
        handlers.register("metrics.stuck", async () => undefined);
        const doc = await enqueue("metrics.stuck", "stuck-1");
        await outboxService.claimBatch("crashed-worker", 10);
        await OutboxModel.updateOne(
            { _id: doc._id },
            {
                $set: {
                    attempts: outbox_max_attempts - 1,
                    claimedAt: new Date(Date.now() - 11 * 60_000),
                },
            },
        );

        const before = await metricValue("outbox_deliveries_total", {
            type: "metrics.stuck",
            outcome: "dead_letter",
        });

        await runTick(handlers);

        expect(
            (await metricValue("outbox_deliveries_total", {
                type: "metrics.stuck",
                outcome: "dead_letter",
            })) - before,
        ).toBe(1);
        const stored = await OutboxModel.findById(doc._id).exec();
        expect(stored?.status).toBe("failed");
    });

    it("exports bounded pending gauges: registered types labelled, unhandled aggregated", async () => {
        const handlers = new OutboxHandlers();
        handlers.register("metrics.pending", async () => undefined);
        await enqueue("metrics.pending", "pending-1");
        await enqueue("metrics.pending", "pending-2");
        await enqueue("metrics.unregistered", "pending-3");

        await runTick(handlers);

        expect(await metricValue("outbox_pending", { type: "metrics.pending" })).toBe(0);
        // The unhandled backlog stays visible without a free-form type label.
        expect(await metricValue("outbox_pending_unhandled")).toBe(1);

        const stored = await OutboxModel.findOne({ type: "metrics.unregistered" }).exec();
        expect(stored?.status).toBe("pending");
        expect(stored?.attempts).toBe(0);
    });

    it("exposes active leases, attempts, lease recoveries and bounded-outcome latency", async () => {
        const handlers = new OutboxHandlers();
        let activeDuringHandler = 0;
        handlers.register("metrics.observe", async () => {
            const text = await MetricsRegistry.get().render();
            const line = text.split("\n").find((entry) => entry.startsWith("outbox_active_leases"));
            activeDuringHandler = line ? Number(line.trim().split(/\s+/).pop()) : 0;
        });
        await enqueue("metrics.observe", "observe-1");

        const attemptsBefore = await metricValue("outbox_delivery_attempts_total", {
            type: "metrics.observe",
        });
        const latencyBefore = await metricValue("outbox_delivery_duration_seconds_count", {
            outcome: "delivered",
        });

        await runTick(handlers);

        expect(activeDuringHandler).toBeGreaterThanOrEqual(1);
        expect(await metricValue("outbox_active_leases")).toBe(0);
        expect(
            (await metricValue("outbox_delivery_attempts_total", {
                type: "metrics.observe",
            })) - attemptsBefore,
        ).toBe(1);
        expect(
            (await metricValue("outbox_delivery_duration_seconds_count", {
                outcome: "delivered",
            })) - latencyBefore,
        ).toBe(1);

        // Expired lease recovery is counted and the active-lease gauge drains again.
        const stuck = await enqueue("metrics.recovered", "recover-1");
        await outboxService.claimBatch("crashed-worker", 10);
        await OutboxModel.updateOne(
            { _id: stuck._id },
            { $set: { claimedAt: new Date(Date.now() - 11 * 60_000) } },
        );
        const recoveredHandlers = new OutboxHandlers();
        recoveredHandlers.register("metrics.recovered", async () => undefined);
        const recoveriesBefore = await metricValue("outbox_lease_recoveries_total");
        await runTick(recoveredHandlers);
        expect((await metricValue("outbox_lease_recoveries_total")) - recoveriesBefore).toBe(1);
        expect(await metricValue("outbox_active_leases")).toBe(0);

        // Latency outcome labels stay inside the closed, bounded set.
        const text = await MetricsRegistry.get().render();
        for (const line of text.split("\n")) {
            if (!line.startsWith("outbox_delivery_duration_seconds_count{")) continue;
            const outcome = /outcome="([^"]+)"/.exec(line)?.[1];
            expect(["delivered", "retry", "dead_letter", "superseded", "aborted"]).toContain(
                outcome,
            );
        }
    });

    it("keeps recipient and credential values out of every outbox metric", async () => {
        const handlers = new OutboxHandlers();
        handlers.register("metrics.private", async () => undefined);
        await enqueue("metrics.private", "private-1");
        await runTick(handlers);

        const text = await MetricsRegistry.get().render();
        const outboxLines = text
            .split("\n")
            .filter((line) => line.startsWith("outbox_"))
            .join("\n");

        expect(outboxLines).not.toContain("customer@example.test");
        expect(outboxLines).not.toContain("secret-reset-token-value");

        // Label values come from the handler registry / enum, never from data.
        for (const line of outboxLines.split("\n")) {
            if (!line.startsWith("outbox_pending{")) continue;
            const type = /type="([^"]+)"/.exec(line)?.[1];
            expect(type === undefined || handlers.registeredTypes().includes(type)).toBe(true);
            expect(type).not.toBe("metrics.unregistered");
        }
    });
});
