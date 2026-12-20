import type { PaymentEnvironment, PaymentProviderId } from "@modules/money/payment.constants.js";

export type { PaymentEnvironment, PaymentProviderId };

/**
 * Provider boundary for payment initiation and verification.
 *
 * Operations are provider-neutral and results/errors are normalized. Optional operations are declared
 * through capabilities and implemented only where the provider actually supports them, so a new adapter
 * is not forced to implement unsupported behaviour. Provider-specific response parsing stays in the
 * adapter; core payment state only sees normalized statuses.
 */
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

export type PaymentProviderMetadata = Readonly<Record<string, string | number | boolean | null>>;

export interface PaymentInitiationResult {
    readonly providerOrderId: string;
    readonly checkoutUrl: string;
    readonly metadata?: PaymentProviderMetadata;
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
    /** Provider-side transaction/bank reference, normalized across gateways. */
    readonly providerTransactionId: string | null;
    readonly paymentMethod: string | null;
    readonly metadata?: PaymentProviderMetadata;
}

/**
 * What an adapter can actually do. The service checks these flags before calling optional methods
 * and never invents unsupported provider behaviour (for example webhook processing for a redirect-only
 * gateway).
 */
export interface PaymentProviderCapabilities {
    readonly initiation: boolean;
    readonly verification: boolean;
    readonly cancellation: boolean;
    readonly webhooks: boolean;
    readonly currencies: readonly string[];
    readonly sandboxOnly: boolean;
}

export interface PaymentProvider {
    readonly id: PaymentProviderId;
    readonly displayName: string;
    readonly environment: PaymentEnvironment;
    readonly capabilities: PaymentProviderCapabilities;
    isConfigured(): boolean;
    initiatePayment(input: PaymentInitiationRequest): Promise<PaymentInitiationResult>;
    verifyPayment(input: PaymentVerificationRequest): Promise<PaymentVerificationResult>;
    /** Optional: only call when `capabilities.cancellation` is true. */
    cancelPayment?(input: PaymentVerificationRequest): Promise<PaymentVerificationResult>;
}

/** Normalized provider error categories returned by every adapter. */
export type PaymentProviderErrorKind = "unavailable" | "malformed_response" | "mismatch";

export class PaymentProviderError extends Error {
    constructor(
        public readonly kind: PaymentProviderErrorKind,
        public readonly reason: string,
        message: string,
    ) {
        super(message);
        this.name = new.target.name;
    }
}

/** Provider could not be reached, timed out, or answered with an error. The reason is a bounded label. */
export class PaymentProviderUnavailableError extends PaymentProviderError {
    constructor(reason: string) {
        super("unavailable", reason, "Payment provider unavailable");
    }
}

/** Provider answered in a shape or with a status this integration does not accept. */
export class PaymentProviderMalformedResponseError extends PaymentProviderError {
    constructor(reason: string) {
        super("malformed_response", reason, "Payment provider returned an invalid response");
    }
}

/** Provider response did not match the server-side intent (identity, amount or currency). */
export class PaymentProviderMismatchError extends PaymentProviderError {
    constructor(reason: string) {
        super("mismatch", reason, "Payment provider response did not match the payment request");
    }
}
