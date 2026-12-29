import { describe, expect, it } from "vitest";
import {
    PaymentProviderUnavailableError,
    type PaymentInitiationRequest,
} from "@modules/money/services/payment-provider.js";
import {
    ShurjoPayProvider,
    formatBdtMinor,
    parseBdtMinor,
    type ShurjoPayConfig,
    type ShurjoPaySdk,
} from "@modules/money/providers/shurjopay.provider.js";

const config: ShurjoPayConfig = {
    endpoint: "https://sandbox.shurjopayment.com",
    username: "sp_sandbox",
    credential: "test-sandbox-credential",
    prefix: "NOK",
    returnUrl: "http://localhost:5014/payments/shurjopay/return",
    timeoutMs: 100,
};

const request: PaymentInitiationRequest = {
    orderId: "SW1234567890abcdef",
    amountMinor: 125_050,
    currency: "BDT",
    customer: {
        name: "Test Client",
        email: "client@example.test",
        phone: "01700000000",
        address: "ScopeWise sandbox test",
        city: "Dhaka",
        postCode: "1000",
    },
    clientIp: "127.0.0.1",
};

interface FakeSdkControls {
    readonly sdk: ShurjoPaySdk;
    readonly configCalls: unknown[][];
    readonly paymentParams: Record<string, unknown>[];
    readonly verifyCalls: string[];
    setPaymentReply: (
        fn: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => void,
    ) => void;
    setVerifyReply: (
        fn: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => void,
    ) => void;
}

const fakeSdk = (): FakeSdkControls => {
    const configCalls: unknown[][] = [];
    const paymentParams: Record<string, unknown>[] = [];
    const verifyCalls: string[] = [];
    let paymentReply: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => void = (
        resolve,
    ) => resolve({});
    let verifyReply: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => void = (
        resolve,
    ) => resolve({});
    const sdk: ShurjoPaySdk = {
        config: (...args) => {
            configCalls.push(args);
        },
        makePayment: (params, onSuccess, onError) => {
            paymentParams.push(params);
            paymentReply(onSuccess, onError);
        },
        verifyPayment: (orderId, onSuccess, onError) => {
            verifyCalls.push(orderId);
            verifyReply(onSuccess, onError);
        },
    };
    return {
        sdk,
        configCalls,
        paymentParams,
        verifyCalls,
        setPaymentReply: (fn) => {
            paymentReply = fn;
        },
        setVerifyReply: (fn) => {
            verifyReply = fn;
        },
    };
};

const initiationResponse = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    checkout_url: "https://securepay.shurjopayment.com/spaycheckout/?token=test",
    sp_order_id: "NOK1234567890",
    customer_order_id: request.orderId,
    amount: "1250.50",
    currency: "BDT",
    transactionStatus: "Initiated",
    ...overrides,
});

const verificationResponse = (
    overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
    order_id: "NOK1234567890",
    customer_order_id: request.orderId,
    amount: "1250.5000",
    currency: "BDT",
    sp_code: "1000",
    sp_message: "Success",
    transaction_status: "Success",
    bank_status: "Success",
    bank_trx_id: "BANK-REF-1",
    method: "bkash",
    ...overrides,
});

describe("amount parsing helpers", () => {
    it("formats integer poisha as major-unit BDT without floating point", () => {
        expect(formatBdtMinor(0)).toBe("0.00");
        expect(formatBdtMinor(5)).toBe("0.05");
        expect(formatBdtMinor(125_050)).toBe("1250.50");
        expect(formatBdtMinor(10_001)).toBe("100.01");
        expect(() => formatBdtMinor(-1)).toThrow(RangeError);
    });

    it("parses provider amounts exactly and rejects sub-poisha precision", () => {
        expect(parseBdtMinor("10")).toBe(1_000);
        expect(parseBdtMinor("10.5")).toBe(1_050);
        expect(parseBdtMinor("10.05")).toBe(1_005);
        expect(parseBdtMinor("10.5000")).toBe(1_050);
        expect(parseBdtMinor(10.25)).toBe(1_025);
        expect(parseBdtMinor("10.001")).toBeNull();
        expect(parseBdtMinor("10.1234")).toBeNull();
        expect(parseBdtMinor("-1.00")).toBeNull();
        expect(parseBdtMinor("not-a-number")).toBeNull();
    });
});

describe("ShurjoPayProvider configuration", () => {
    it("declares provider-neutral identity and honest capabilities", () => {
        const provider = new ShurjoPayProvider(config, () => fakeSdk().sdk);
        expect(provider.id).toBe("shurjopay");
        expect(provider.displayName).toBe("ShurjoPay");
        expect(provider.environment).toBe("sandbox");
        expect(provider.capabilities).toEqual({
            initiation: true,
            verification: true,
            cancellation: false,
            webhooks: false,
            currencies: ["BDT"],
            sandboxOnly: true,
        });
    });
    it("reports unconfigured without credentials and never calls the SDK", async () => {
        const controls = fakeSdk();
        const provider = new ShurjoPayProvider(null, () => controls.sdk);
        expect(provider.isConfigured()).toBe(false);
        await expect(provider.initiatePayment(request)).rejects.toMatchObject({
            name: "PaymentProviderUnavailableError",
            reason: "not_configured",
        });
        expect(controls.configCalls).toHaveLength(0);
    });

    it("refuses a non-sandbox endpoint even if credentials are supplied", async () => {
        const controls = fakeSdk();
        const provider = new ShurjoPayProvider(
            { ...config, endpoint: "https://engine.shurjopayment.com" },
            () => controls.sdk,
        );
        expect(provider.isConfigured()).toBe(false);
        await expect(provider.initiatePayment(request)).rejects.toBeInstanceOf(
            PaymentProviderUnavailableError,
        );
    });

    it("configures the official SDK with sandbox endpoint, prefix and return URL", async () => {
        const controls = fakeSdk();
        controls.setPaymentReply((resolve) => resolve(initiationResponse()));
        const provider = new ShurjoPayProvider(config, () => controls.sdk);

        await provider.initiatePayment(request);

        expect(controls.configCalls).toEqual([
            [
                "https://sandbox.shurjopayment.com",
                "sp_sandbox",
                "test-sandbox-credential",
                "NOK",
                "http://localhost:5014/payments/shurjopay/return",
            ],
        ]);
    });
});

describe("ShurjoPayProvider payment initiation", () => {
    it("constructs the SDK payment request with BDT major units and maps the checkout response", async () => {
        const controls = fakeSdk();
        controls.setPaymentReply((resolve) => resolve(initiationResponse()));
        const provider = new ShurjoPayProvider(config, () => controls.sdk);

        const result = await provider.initiatePayment(request);

        expect(result).toEqual({
            providerOrderId: "NOK1234567890",
            checkoutUrl: "https://securepay.shurjopayment.com/spaycheckout/?token=test",
        });
        expect(controls.paymentParams).toEqual([
            expect.objectContaining({
                amount: "1250.50",
                currency: "BDT",
                order_id: request.orderId,
                customer_name: "Test Client",
                customer_email: "client@example.test",
                customer_phone: "01700000000",
                customer_address: "ScopeWise sandbox test",
                customer_city: "Dhaka",
                customer_post_code: "1000",
                client_ip: "127.0.0.1",
            }),
        ]);
    });

    it("rejects malformed initiation responses and transactional mismatches", async () => {
        const cases: Array<[Record<string, unknown>, string, string]> = [
            [
                { checkout_url: "http://evil.example/pay" },
                "PaymentProviderMalformedResponseError",
                "invalid_checkout_url",
            ],
            [
                { checkout_url: "https://securepay.shurjopayment.com/x", sp_order_id: "" },
                "PaymentProviderMalformedResponseError",
                "invalid_provider_order_id",
            ],
            [{ customer_order_id: "OTHER" }, "PaymentProviderMismatchError", "order_mismatch"],
            [{ currency: "USD" }, "PaymentProviderMismatchError", "currency_mismatch"],
            [{ amount: "1250.49" }, "PaymentProviderMismatchError", "amount_mismatch"],
        ];
        for (const [override, name, reason] of cases) {
            const controls = fakeSdk();
            controls.setPaymentReply((resolve) => resolve(initiationResponse(override)));
            const provider = new ShurjoPayProvider(config, () => controls.sdk);
            await expect(provider.initiatePayment(request)).rejects.toMatchObject({
                name,
                reason,
            });
        }
    });

    it("maps SDK errors and timeouts to a bounded unavailable error", async () => {
        const controls = fakeSdk();
        controls.setPaymentReply((_resolve, reject) => reject(new Error("secret upstream detail")));
        const provider = new ShurjoPayProvider(config, () => controls.sdk);
        await expect(provider.initiatePayment(request)).rejects.toMatchObject({
            name: "PaymentProviderUnavailableError",
            reason: "provider_error",
        });

        const hanging = fakeSdk();
        hanging.setPaymentReply(() => undefined);
        const timed = new ShurjoPayProvider(config, () => hanging.sdk, 20);
        await expect(timed.initiatePayment(request)).rejects.toMatchObject({
            name: "PaymentProviderUnavailableError",
            reason: "timeout",
        });
    });
});

describe("ShurjoPayProvider verification", () => {
    const verifyInput = {
        providerOrderId: "NOK1234567890",
        orderId: request.orderId,
        amountMinor: request.amountMinor,
        currency: "BDT" as const,
    };

    it("maps a successful verification array response", async () => {
        const controls = fakeSdk();
        controls.setVerifyReply((resolve) => resolve([verificationResponse()]));
        const provider = new ShurjoPayProvider(config, () => controls.sdk);

        await expect(provider.verifyPayment(verifyInput)).resolves.toMatchObject({
            status: "verified",
            providerOrderId: "NOK1234567890",
            orderId: request.orderId,
            amountMinor: request.amountMinor,
            currency: "BDT",
            providerCode: "1000",
            providerTransactionId: "BANK-REF-1",
            paymentMethod: "bkash",
        });
        expect(controls.verifyCalls).toEqual(["NOK1234567890"]);
    });

    it("maps failed, cancelled and pending provider states", async () => {
        const cases: Array<[Record<string, unknown>, string]> = [
            [{ sp_code: "1001", transaction_status: "Failed", bank_status: "Failed" }, "failed"],
            [
                { sp_code: "1002", transaction_status: "Cancelled", bank_status: "Cancel" },
                "cancelled",
            ],
            [{ sp_code: "1068", transaction_status: null, bank_status: null }, "pending"],
        ];
        for (const [override, status] of cases) {
            const controls = fakeSdk();
            controls.setVerifyReply((resolve) => resolve([verificationResponse(override)]));
            const provider = new ShurjoPayProvider(config, () => controls.sdk);
            await expect(provider.verifyPayment(verifyInput)).resolves.toMatchObject({ status });
        }
    });

    it("rejects invalid responses, identity/amount/currency mismatches and unknown status codes", async () => {
        const cases: Array<[unknown, string, string]> = [
            [null, "PaymentProviderMalformedResponseError", "malformed_response"],
            [
                [verificationResponse({ order_id: "OTHER-ORDER" })],
                "PaymentProviderMismatchError",
                "provider_reference_mismatch",
            ],
            [
                [verificationResponse({ customer_order_id: "OTHER-CUSTOMER" })],
                "PaymentProviderMismatchError",
                "order_mismatch",
            ],
            [
                [verificationResponse({ currency: "USD" })],
                "PaymentProviderMismatchError",
                "currency_mismatch",
            ],
            [
                [verificationResponse({ amount: "1250.49" })],
                "PaymentProviderMismatchError",
                "amount_mismatch",
            ],
            [
                [
                    verificationResponse({
                        sp_code: "9999",
                        transaction_status: "Unknown",
                        bank_status: "Unknown",
                    }),
                ],
                "PaymentProviderMalformedResponseError",
                "unexpected_status",
            ],
            [
                [
                    verificationResponse({
                        sp_code: "1001",
                        transaction_status: "Success",
                        bank_status: "Success",
                    }),
                ],
                "PaymentProviderMalformedResponseError",
                "unexpected_status_code",
            ],
        ];
        for (const [raw, name, reason] of cases) {
            const controls = fakeSdk();
            controls.setVerifyReply((resolve) => resolve(raw));
            const provider = new ShurjoPayProvider(config, () => controls.sdk);
            await expect(provider.verifyPayment(verifyInput)).rejects.toMatchObject({
                name,
                reason,
            });
        }
    });

    it("maps verification timeout and provider error safely", async () => {
        const errorControls = fakeSdk();
        errorControls.setVerifyReply((_resolve, reject) =>
            reject(new Error("raw provider failure")),
        );
        const errorProvider = new ShurjoPayProvider(config, () => errorControls.sdk);
        await expect(errorProvider.verifyPayment(verifyInput)).rejects.toMatchObject({
            name: "PaymentProviderUnavailableError",
            reason: "provider_error",
        });

        const hanging = fakeSdk();
        hanging.setVerifyReply(() => undefined);
        const timed = new ShurjoPayProvider(config, () => hanging.sdk, 20);
        await expect(timed.verifyPayment(verifyInput)).rejects.toMatchObject({
            name: "PaymentProviderUnavailableError",
            reason: "timeout",
        });
    });

    it("never puts credentials or checkout tokens into thrown errors", async () => {
        const controls = fakeSdk();
        controls.setPaymentReply((_resolve, reject) =>
            reject(new Error("credential secret token")),
        );
        const provider = new ShurjoPayProvider(config, () => controls.sdk);
        const error = await provider.initiatePayment(request).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(PaymentProviderUnavailableError);
        expect(JSON.stringify(error)).not.toMatch(/test-sandbox-credential|secret|token/i);
    });
});
