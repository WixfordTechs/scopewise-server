import { describe, expect, it } from "vitest";
import { PaymentService } from "@modules/money/services/payment.service.js";
import type {
    PaymentInitiationResult,
    PaymentProvider,
    PaymentVerificationResult,
} from "@modules/money/services/payment-provider.js";
import type { PaymentProviderId } from "@modules/money/payment.constants.js";
import { ServiceUnavailableError } from "@shared/errors/app.error.js";

/**
 * D-M14-01 is approved conditionally: "written legal clearance and partner contract first". The business
 * model is a licensed partner that holds and moves client money; no live adapter exists and none may be
 * used. This guards the service boundary: a live-environment adapter is refused before any database work,
 * so no intent, funding, ledger entry or invoice can be created through it.
 */
const liveProvider: PaymentProvider = {
    id: "livepay" as PaymentProviderId,
    displayName: "Live Pay (test double)",
    environment: "live",
    capabilities: {
        initiation: true,
        verification: true,
        cancellation: true,
        webhooks: true,
        currencies: ["BDT"],
        sandboxOnly: false,
    },
    isConfigured: () => true,
    initiatePayment: async (input): Promise<PaymentInitiationResult> => ({
        providerOrderId: `live-${input.orderId}`,
        checkoutUrl: "https://livepay.example.test/checkout",
    }),
    verifyPayment: async (input): Promise<PaymentVerificationResult> => ({
        status: "verified",
        providerOrderId: input.providerOrderId,
        orderId: input.orderId,
        amountMinor: input.amountMinor,
        currency: input.currency,
        providerCode: "ok",
        providerTransactionId: null,
        paymentMethod: null,
    }),
};

describe("payment service live guard (D-M14-01 conditional)", () => {
    it("refuses to start a payment through a live adapter", async () => {
        const service = new PaymentService(liveProvider);
        await expect(
            service.initiatePayment("507f1f77bcf86cd799439011", "507f1f77bcf86cd799439012", {
                ip: "127.0.0.1",
            }),
        ).rejects.toBeInstanceOf(ServiceUnavailableError);
    });

    it("names the reason without exposing provider details", async () => {
        const service = new PaymentService(liveProvider);
        await expect(
            service.initiatePayment("507f1f77bcf86cd799439011", "507f1f77bcf86cd799439012", {
                ip: "127.0.0.1",
                provider: "livepay",
            }),
        ).rejects.toThrow(/live payments are not enabled/i);
    });
});
