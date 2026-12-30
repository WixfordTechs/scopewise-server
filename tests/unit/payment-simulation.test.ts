import { describe, expect, it } from "vitest";
import {
    demo_simulated_label,
    refund_state_machine,
    statement_row_states,
    type RefundStatus,
} from "@modules/money/money.constants.js";
import { demo_fee_versions, demo_invoice } from "@modules/money/demo-finance.constants.js";
import {
    SimulatedPayoutProvider,
    activePayoutProvider,
} from "@modules/money/services/payout-provider.js";
import { paymentLiveReadiness } from "@modules/money/services/payment-live-readiness.js";
import { activePaymentProviderRegistry } from "@modules/money/services/payment-provider-registry.js";

/**
 * Development-mode money safety: everything this sprint added runs against simulations, and a simulation can
 * never satisfy or bypass the live gate.
 */
describe("simulated money operations are labelled and never claim real movement", () => {
    it("never reports a real transfer from the only payout provider", async () => {
        const port = activePayoutProvider();
        expect(port.capabilities.realTransfer).toBe(false);
        expect(port.capabilities.sandboxOnly).toBe(true);
        const result = await port.execute({
            payoutId: "abc123",
            agencyId: "agency1",
            amountMinor: 250_000,
            currency: "BDT",
            method: "bKash",
            accountName: "Studio",
        });
        expect(result.simulated).toBe(true);
        expect(result.label).toBe(demo_simulated_label);
        expect(result.status).toBe("simulated_paid");
    });

    it("returns the same deterministic reference for the same payout every time", async () => {
        const provider = new SimulatedPayoutProvider();
        const input = {
            payoutId: "payout-1",
            agencyId: "agency1",
            amountMinor: 100,
            currency: "BDT" as const,
            method: "bKash",
            accountName: "Studio",
        };
        const first = await provider.execute(input);
        const second = await provider.execute(input);
        expect(first.reference).toBe(second.reference);
        expect(first.reference).toContain(demo_simulated_label);
    });

    it("keeps the live gate closed and no live adapter enabled", () => {
        const readiness = paymentLiveReadiness();
        expect(readiness.liveAuthorized).toBe(false);
        expect(readiness.status).toBe("blocked");
        const enabled = activePaymentProviderRegistry()
            .enabled()
            .map((provider) => provider.environment);
        expect(enabled.every((environment) => environment === "sandbox")).toBe(true);
    });

    it("cannot satisfy a readiness check with a demo value from the demo constants", () => {
        // The demo fee/invoice values live in code. The gate reads attestation references from
        // configuration, so no demo constant can ever appear in it.
        const readiness = paymentLiveReadiness({
            PAYMENT_LIVE_FEES_APPROVED_REF: demo_invoice.bin,
            PAYMENT_LIVE_INVOICE_CONFIG_APPROVED_REF: demo_invoice.issuer,
        });
        expect(readiness.liveAuthorized).toBe(false);
        expect(readiness.missing).toContain("partner_contract_signed");
        expect(demo_fee_versions.transaction.value).toBe(500);
        expect(demo_invoice.vatLabel).toContain("DEMO");
    });
});

describe("refund state machine", () => {
    const allowed: Array<[RefundStatus, RefundStatus]> = [
        ["requested", "approved"],
        ["requested", "rejected"],
        ["approved", "processing"],
        ["processing", "done"],
        ["processing", "failed"],
    ];
    const forbidden: Array<[RefundStatus, RefundStatus]> = [
        ["requested", "done"],
        ["rejected", "approved"],
        ["done", "processing"],
        ["failed", "done"],
    ];

    it("allows only the declared transitions", () => {
        for (const [from, to] of allowed) {
            expect(refund_state_machine[from]).toContain(to);
        }
        for (const [from, to] of forbidden) {
            expect(refund_state_machine[from]).not.toContain(to);
        }
    });

    it("treats done, rejected and failed as terminal", () => {
        expect(refund_state_machine.done).toEqual([]);
        expect(refund_state_machine.rejected).toEqual([]);
        expect(refund_state_machine.failed).toEqual([]);
    });
});

describe("statement import vocabulary", () => {
    it("has a state for every match outcome, including duplicates and invalid rows", () => {
        expect([...statement_row_states].sort()).toEqual([
            "duplicate",
            "invalid",
            "matched",
            "mismatch",
            "unmatched",
        ]);
    });
});
