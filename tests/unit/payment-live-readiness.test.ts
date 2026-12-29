import { describe, expect, it } from "vitest";
import { paymentLiveReadiness } from "@modules/money/services/payment-live-readiness.js";

const all = {
    PAYMENT_LIVE_ACTIVATION: "enabled",
    PAYMENT_LIVE_PROVIDER: "partnerpay",
    PAYMENT_LIVE_PARTNER_CONTRACT_REF: "contract-2026-001",
    PAYMENT_LIVE_LEGAL_CLEARANCE_REF: "legal-memo-2026-01",
    PAYMENT_LIVE_KYC_DELEGATION: "confirmed",
    PAYMENT_LIVE_FEES_APPROVED_REF: "accountant-fees-2026",
    PAYMENT_LIVE_INVOICE_CONFIG_APPROVED_REF: "accountant-invoice-2026",
} as const;

describe("payment live readiness gate (D-M14-01 conditional)", () => {
    it("blocks live money while the condition is unsatisfied and names every missing prerequisite", () => {
        const readiness = paymentLiveReadiness({});
        expect(readiness.status).toBe("blocked");
        expect(readiness.liveAuthorized).toBe(false);
        expect(readiness.activatedProviderId).toBeNull();
        expect(readiness.missing).toEqual([
            "partner_contract_signed",
            "legal_clearance_written",
            "kyc_aml_responsibility_confirmed",
            "fees_approved",
            "invoice_config_approved",
            "live_provider_selected",
            "owner_live_activation",
        ]);
        // Every check names the person who has to supply it — never the agent.
        expect(readiness.checks.map((check) => check.owner)).toEqual([
            "legal",
            "legal",
            "legal",
            "accountant",
            "accountant",
            "owner",
            "owner",
        ]);
    });

    it("reports ready and names the activated provider only when every prerequisite is attested", () => {
        const readiness = paymentLiveReadiness(all);
        expect(readiness).toMatchObject({
            status: "ready",
            liveAuthorized: true,
            activatedProviderId: "partnerpay",
            missing: [],
        });
        expect(readiness.checks.every((check) => check.ok)).toBe(true);
    });

    it("stays blocked when any single prerequisite is dropped", () => {
        for (const key of Object.keys(all) as (keyof typeof all)[]) {
            const partial: Record<string, string | undefined> = { ...all };
            delete partial[key];
            const readiness = paymentLiveReadiness(partial);
            expect(readiness.liveAuthorized, key).toBe(false);
            expect(readiness.status, key).toBe("blocked");
            expect(readiness.activatedProviderId, key).toBeNull();
        }
    });

    it("does not accept a blank or whitespace reference as an attestation", () => {
        const readiness = paymentLiveReadiness({
            ...all,
            PAYMENT_LIVE_PARTNER_CONTRACT_REF: "   ",
        });
        expect(readiness.liveAuthorized).toBe(false);
        expect(readiness.missing).toContain("partner_contract_signed");
    });

    it("treats a partial KYC value as not confirmed", () => {
        const readiness = paymentLiveReadiness({
            ...all,
            PAYMENT_LIVE_KYC_DELEGATION: "pending",
        });
        expect(readiness.missing).toEqual(["kyc_aml_responsibility_confirmed"]);
    });
});
