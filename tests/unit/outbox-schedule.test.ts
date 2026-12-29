import { describe, expect, it } from "vitest";
import {
    outbox_backoff_ms,
    outbox_claim_batch_max,
    outbox_delivery_timeout_ms,
    outbox_max_attempts,
} from "@shared/outbox/outbox.service.js";

describe("outbox retry/backoff bounds", () => {
    it("keeps the approved deterministic exponential schedule and ceiling", () => {
        expect(outbox_max_attempts).toBe(5);
        expect(outbox_backoff_ms(1)).toBe(60_000);
        expect(outbox_backoff_ms(2)).toBe(5 * 60_000);
        expect(outbox_backoff_ms(3)).toBe(30 * 60_000);
        expect(outbox_backoff_ms(4)).toBe(2 * 3_600_000);
        expect(outbox_backoff_ms(5)).toBe(12 * 3_600_000);
        // Capped at 12h and safe for invalid/future attempts (no unbounded loop or NaN delay).
        expect(outbox_backoff_ms(6)).toBe(12 * 3_600_000);
        expect(outbox_backoff_ms(0)).toBe(60_000);
        expect(outbox_backoff_ms(-5)).toBe(60_000);
        expect(outbox_backoff_ms(100)).toBe(12 * 3_600_000);
    });

    it("has a code-defined claim batch ceiling and per-event timeout below the scheduler lease", () => {
        expect(outbox_claim_batch_max).toBe(100);
        expect(outbox_delivery_timeout_ms).toBe(30_000);
        expect(outbox_delivery_timeout_ms).toBeLessThan(120_000);
    });
});
