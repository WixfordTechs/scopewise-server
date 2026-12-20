/**
 * Provider boundary for sandbox payment testing.
 *
 * Only the ShurjoPay sandbox adapter is implemented for now (local testing only). Business services
 * depend on this interface, never on the SDK, so provider responses can be validated and mapped in
 * one place. No live credentials or live endpoint are supported by this contract.
 */
export type PaymentProviderId = "shurjopay";
export type PaymentEnvironment = "sandbox";

export interface PaymentCustomer {
    readonly name: string;
    readonly email: string;
    readonly phone: string;
    readonly address: string;
    readonly city: string;
    readonly postCode: string;
}

export interface PaymentInitiationRequest {
    readonly orderId: string;
    readonly amountMinor: number;
    readonly currency: "BDT";
    readonly customer: PaymentCustomer;
    readonly clientIp: string;
}

export interface PaymentInitiationResult {
    readonly providerOrderId: string;
    readonly checkoutUrl: string;
}

export type PaymentVerificationStatus = "verified" | "failed" | "cancelled" | "pending";

export interface PaymentVerificationRequest {
    readonly providerOrderId: string;
    readonly orderId: string;
    readonly amountMinor: number;
    readonly currency: "BDT";
}

export interface PaymentVerificationResult {
    readonly status: PaymentVerificationStatus;
    readonly providerOrderId: string;
    readonly orderId: string;
    readonly amountMinor: number;
    readonly currency: "BDT";
    readonly providerCode: string;
    readonly bankTransactionId: string | null;
    readonly paymentMethod: string | null;
}

export interface PaymentProvider {
    readonly id: PaymentProviderId;
    readonly environment: PaymentEnvironment;
    isConfigured(): boolean;
    initiatePayment(input: PaymentInitiationRequest): Promise<PaymentInitiationResult>;
    verifyPayment(input: PaymentVerificationRequest): Promise<PaymentVerificationResult>;
}

/** Provider could not be reached, timed out, or answered with an error. The reason is a bounded label. */
export class PaymentProviderUnavailableError extends Error {
    constructor(public readonly reason: string) {
        super("Payment provider unavailable");
        this.name = "PaymentProviderUnavailableError";
    }
}

/** Provider answered in a shape or with a status this integration does not accept. */
export class PaymentProviderMalformedResponseError extends Error {
    constructor(public readonly reason: string) {
        super("Payment provider returned an invalid response");
        this.name = "PaymentProviderMalformedResponseError";
    }
}

/** Provider response did not match the server-side intent (identity, amount or currency). */
export class PaymentProviderMismatchError extends Error {
    constructor(public readonly reason: string) {
        super("Payment provider response did not match the payment request");
        this.name = "PaymentProviderMismatchError";
    }
}
