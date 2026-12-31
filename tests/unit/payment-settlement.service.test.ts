import { describe, expect, it, vi } from "vitest";
import {
    PaymentSettlementService,
    settlementPartnerRef,
} from "@modules/money/services/payment-settlement.service.js";
import { paymentLiveReadiness } from "@modules/money/services/payment-live-readiness.js";

type SettlementIntent = Parameters<PaymentSettlementService["settleVerified"]>[0];

const intent = (over: Partial<SettlementIntent> = {}): SettlementIntent => ({
    environment: "live",
    status: "verified",
    provider: "partnerpay",
    providerOrderId: "PO-1",
    orderId: "SW1",
    milestoneId: "m-1" as unknown as SettlementIntent["milestoneId"],
    ...over,
});

const ready = () =>
    paymentLiveReadiness({
        PAYMENT_LIVE_ACTIVATION: "enabled",
        PAYMENT_LIVE_PROVIDER: "partnerpay",
        PAYMENT_LIVE_PARTNER_CONTRACT_REF: "contract-2026-001",
        PAYMENT_LIVE_LEGAL_CLEARANCE_REF: "legal-memo-2026-01",
        PAYMENT_LIVE_KYC_DELEGATION: "confirmed",
        PAYMENT_LIVE_FEES_APPROVED_REF: "accountant-fees-2026",
        PAYMENT_LIVE_INVOICE_CONFIG_APPROVED_REF: "accountant-invoice-2026",
    });

describe("payment → money settlement bridge (D-M14-01)", () => {
    it("never settles a sandbox intent, even if the live gate is open", async () => {
        const recordFunding = vi.fn();
        const service = new PaymentSettlementService({
            recordFunding,
            readiness: ready,
            inTransaction: async (work) => work({} as never),
        });
        const outcome = await service.settleVerified(intent({ environment: "sandbox" }));
        expect(outcome).toEqual({ kind: "sandbox_only" });
        expect(recordFunding).not.toHaveBeenCalled();
    });

    it("never settles an intent that is not verified", async () => {
        const recordFunding = vi.fn();
        const service = new PaymentSettlementService({
            recordFunding,
            readiness: ready,
            inTransaction: async (work) => work({} as never),
        });
        expect(await service.settleVerified(intent({ status: "pending" }))).toEqual({
            kind: "sandbox_only",
        });
        expect(recordFunding).not.toHaveBeenCalled();
    });

    it("refuses a live intent while the gate is blocked and reports what is missing", async () => {
        const recordFunding = vi.fn();
        const service = new PaymentSettlementService({
            recordFunding,
            readiness: () => paymentLiveReadiness({}),
            inTransaction: async (work) => work({} as never),
        });
        const outcome = await service.settleVerified(intent());
        expect(outcome.kind).toBe("not_authorized");
        if (outcome.kind === "not_authorized") {
            expect(outcome.missing).toContain("legal_clearance_written");
            expect(outcome.missing).toContain("partner_contract_signed");
        }
        expect(recordFunding).not.toHaveBeenCalled();
    });

    it("refuses a live intent whose provider is not the activated one", async () => {
        const recordFunding = vi.fn();
        const service = new PaymentSettlementService({
            recordFunding,
            readiness: ready,
            inTransaction: async (work) => work({} as never),
        });
        const outcome = await service.settleVerified(intent({ provider: "otherpay" }));
        expect(outcome.kind).toBe("not_authorized");
        expect(recordFunding).not.toHaveBeenCalled();
    });

    it("settles a verified live intent once the gate is open, with a deterministic partner reference", async () => {
        const recordFunding = vi.fn(async () => "fund-1");
        const service = new PaymentSettlementService({
            recordFunding,
            readiness: ready,
            inTransaction: async (work) => work({} as never),
        });
        const outcome = await service.settleVerified(intent());
        expect(outcome).toEqual({ kind: "settled", fundId: "fund-1" });
        expect(recordFunding).toHaveBeenCalledWith(
            {
                milestoneId: "m-1",
                partnerRef: "payment:partnerpay:PO-1",
                via: "payment:partnerpay",
            },
            expect.anything(),
        );
        // The same intent always produces the same reference, so a replayed verification cannot fund twice.
        expect(settlementPartnerRef(intent())).toBe(settlementPartnerRef(intent()));
        expect(settlementPartnerRef(intent({ providerOrderId: null }))).toBe(
            "payment:partnerpay:SW1",
        );
    });
});

describe("development sandbox settlement (PAYMENT_SANDBOX_SETTLE)", () => {
    it("funds the milestone from a verified sandbox payment only when the switch is on", async () => {
        const recordFunding = vi.fn(async () => "fund-sandbox");
        const service = new PaymentSettlementService({
            recordFunding,
            readiness: ready,
            inTransaction: async (work) => work({} as never),
            sandboxSettle: () => true,
        });
        const outcome = await service.settleVerified(
            intent({ environment: "sandbox", provider: "shurjopay" }),
        );
        expect(outcome).toEqual({ kind: "settled", fundId: "fund-sandbox" });
        expect(recordFunding).toHaveBeenCalledWith(
            {
                milestoneId: "m-1",
                partnerRef: "payment:shurjopay:PO-1",
                via: "payment:shurjopay",
            },
            expect.anything(),
        );
    });

    it("still refuses a sandbox payment when the switch is off, and never settles a live one by it", async () => {
        const recordFunding = vi.fn(async () => "fund-1");
        const off = new PaymentSettlementService({
            recordFunding,
            readiness: ready,
            inTransaction: async (work) => work({} as never),
            sandboxSettle: () => false,
        });
        expect(await off.settleVerified(intent({ environment: "sandbox" }))).toEqual({
            kind: "sandbox_only",
        });
        expect(recordFunding).not.toHaveBeenCalled();

        // The switch does not open the live gate: a live intent still needs the readiness checks.
        const blocked = new PaymentSettlementService({
            recordFunding,
            readiness: () => paymentLiveReadiness({}),
            inTransaction: async (work) => work({} as never),
            sandboxSettle: () => true,
        });
        expect(await blocked.settleVerified(intent())).toMatchObject({ kind: "not_authorized" });
        expect(recordFunding).not.toHaveBeenCalled();
    });
});
