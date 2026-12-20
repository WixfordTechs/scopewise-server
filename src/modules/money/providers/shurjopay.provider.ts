import spFactory from "shurjopay";
import { env } from "@config/env.js";
import {
    PaymentProviderMalformedResponseError,
    PaymentProviderMismatchError,
    PaymentProviderUnavailableError,
    type PaymentInitiationRequest,
    type PaymentInitiationResult,
    type PaymentProvider,
    type PaymentProviderCapabilities,
    type PaymentVerificationRequest,
    type PaymentVerificationResult,
} from "@modules/money/services/payment-provider.js";

export const shurjopay_sandbox_endpoint = "https://sandbox.shurjopayment.com";
const default_timeout_ms = 12_000;

export interface ShurjoPayConfig {
    readonly endpoint: string;
    readonly username: string;
    readonly prefix: string;
    readonly returnUrl: string;
    /** Kept separate from username/prefix in this object so it is never logged or serialised. */
    readonly credential: string;
    readonly timeoutMs: number;
}

export interface ShurjoPaySdk {
    config(
        rootUrl: string,
        merchantUsername: string,
        merchantPassword: string,
        merchantKeyPrefix: string,
        returnUrl: string,
    ): void;
    makePayment(
        params: Record<string, unknown>,
        onSuccess: (data: unknown) => void,
        onError: (error: unknown) => void,
    ): void;
    verifyPayment(
        orderId: string,
        onSuccess: (data: unknown) => void,
        onError: (error: unknown) => void,
    ): void;
}

export type ShurjoPaySdkFactory = () => ShurjoPaySdk;

const clean = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

/** Reads the sandbox-only configuration from the validated environment; incomplete groups stay unconfigured. */
export const shurjopayConfigFromEnv = (): ShurjoPayConfig | null => {
    const endpoint = clean(env.SP_ENDPOINT);
    const username = clean(env.SP_USERNAME);
    const credential = clean(env.SP_PASSWORD);
    const prefix = clean(env.SP_PREFIX);
    const returnUrl = clean(env.SP_RETURN_URL);
    if (!endpoint || !username || !credential || !prefix || !returnUrl) return null;
    return Object.freeze({
        endpoint: endpoint.replace(/\/+$/, ""),
        username,
        prefix,
        returnUrl,
        credential,
        timeoutMs: default_timeout_ms,
    });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, max: number): string | null => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed.slice(0, max);
};

const code = (value: unknown): string | null => {
    if (typeof value === "string") {
        const trimmed = value.trim();
        return /^[A-Za-z0-9_-]{1,20}$/.test(trimmed) ? trimmed : null;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
        return String(value).slice(0, 20);
    }
    return null;
};

/** Parses a BDT amount from the provider ("10.00", "10.0000", 10) into integer minor units, or null. */
export const parseBdtMinor = (value: unknown): number | null => {
    const raw = typeof value === "number" ? String(value) : value;
    if (typeof raw !== "string") return null;
    const match = /^(\d{1,12})(?:\.(\d{1,4}))?$/.exec(raw.trim());
    if (!match) return null;
    const whole = match[1]!;
    const fraction = (match[2] ?? "").padEnd(4, "0");
    // Provider sometimes returns four decimals (e.g. 10.0000); reject non-zero sub-poisha precision.
    if (fraction.slice(2) !== "00") return null;
    const minor = Number(whole) * 100 + Number(fraction.slice(0, 2));
    return Number.isSafeInteger(minor) ? minor : null;
};

/** Formats integer poisha as the major-unit decimal string ShurjoPay expects. */
export const formatBdtMinor = (amountMinor: number): string => {
    if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
        throw new RangeError("amountMinor must be a non-negative safe integer");
    }
    const major = Math.floor(amountMinor / 100);
    const minor = amountMinor % 100;
    return `${major}.${String(minor).padStart(2, "0")}`;
};

const isSandboxEndpoint = (endpoint: string): boolean =>
    endpoint.replace(/\/+$/, "") === shurjopay_sandbox_endpoint;

const isTrustedCheckoutUrl = (raw: string): boolean => {
    try {
        const url = new URL(raw);
        if (url.protocol !== "https:") return false;
        if (url.username !== "" || url.password !== "") return false;
        return url.hostname === "shurjopayment.com" || url.hostname.endsWith(".shurjopayment.com");
    } catch {
        return false;
    }
};

const withTimeout = <T>(
    timeoutMs: number,
    start: (resolve: (value: T) => void, reject: (reason: string) => void) => void,
): Promise<T> =>
    new Promise<T>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new PaymentProviderUnavailableError("timeout"));
        }, timeoutMs);
        const finish = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn();
        };
        try {
            start(
                (value) => finish(() => resolve(value)),
                (reason) => finish(() => reject(new PaymentProviderUnavailableError(reason))),
            );
        } catch {
            finish(() => reject(new PaymentProviderUnavailableError("sdk_error")));
        }
    });

const normalizeInitiation = (
    raw: unknown,
    input: PaymentInitiationRequest,
): PaymentInitiationResult => {
    if (!isRecord(raw)) throw new PaymentProviderMalformedResponseError("malformed_response");
    const checkoutUrl = text(raw.checkout_url, 2_000);
    if (!checkoutUrl || !isTrustedCheckoutUrl(checkoutUrl)) {
        throw new PaymentProviderMalformedResponseError("invalid_checkout_url");
    }
    const providerOrderId = text(raw.sp_order_id, 120);
    if (!providerOrderId || !/^[A-Za-z0-9_-]{4,120}$/.test(providerOrderId)) {
        throw new PaymentProviderMalformedResponseError("invalid_provider_order_id");
    }
    if (text(raw.customer_order_id, 64) !== input.orderId) {
        throw new PaymentProviderMismatchError("order_mismatch");
    }
    if (text(raw.currency, 10) !== input.currency) {
        throw new PaymentProviderMismatchError("currency_mismatch");
    }
    if (parseBdtMinor(raw.amount) !== input.amountMinor) {
        throw new PaymentProviderMismatchError("amount_mismatch");
    }
    return { providerOrderId, checkoutUrl };
};

const statusTexts = (row: Record<string, unknown>): string[] =>
    [row.transaction_status, row.transactionStatus, row.bank_status]
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean);

const normalizeVerification = (
    raw: unknown,
    input: PaymentVerificationRequest,
): PaymentVerificationResult => {
    const row: unknown = Array.isArray(raw) ? (raw as unknown[])[0] : raw;
    if (!isRecord(row)) throw new PaymentProviderMalformedResponseError("malformed_response");

    const providerOrderId = text(row.order_id, 120);
    if (!providerOrderId) {
        throw new PaymentProviderMalformedResponseError("missing_provider_order_id");
    }
    if (providerOrderId !== input.providerOrderId) {
        throw new PaymentProviderMismatchError("provider_reference_mismatch");
    }
    if (text(row.customer_order_id, 64) !== input.orderId) {
        throw new PaymentProviderMismatchError("order_mismatch");
    }
    if (text(row.currency, 10) !== input.currency) {
        throw new PaymentProviderMismatchError("currency_mismatch");
    }
    const amountMinor = parseBdtMinor(row.amount);
    if (amountMinor !== input.amountMinor) {
        throw new PaymentProviderMismatchError("amount_mismatch");
    }
    const providerCode = code(row.sp_code);
    if (!providerCode) {
        throw new PaymentProviderMalformedResponseError("missing_status_code");
    }

    const statuses = statusTexts(row);
    const cancelled = statuses.some((value) =>
        ["cancelled", "canceled", "cancel", "expired"].includes(value),
    );
    const failed = statuses.some((value) =>
        ["failed", "fail", "declined", "decline", "rejected", "error"].includes(value),
    );
    const success = statuses.some((value) =>
        ["success", "successful", "completed", "paid", "approved"].includes(value),
    );
    const pending =
        providerCode === "1068" ||
        statuses.some((value) =>
            ["initiated", "pending", "processing", "awaiting_payment"].includes(value),
        );

    const base = {
        providerOrderId,
        orderId: input.orderId,
        amountMinor,
        currency: input.currency,
        providerCode,
        providerTransactionId: text(row.bank_trx_id, 120),
        paymentMethod: text(row.method, 60),
    } as const;

    if (cancelled) return { ...base, status: "cancelled" };
    if (failed) return { ...base, status: "failed" };
    if (success) {
        if (providerCode !== "1000") {
            throw new PaymentProviderMalformedResponseError("unexpected_status_code");
        }
        return { ...base, status: "verified" };
    }
    if (pending) return { ...base, status: "pending" };
    if (providerCode === "1000") return { ...base, status: "verified" };
    throw new PaymentProviderMalformedResponseError("unexpected_status");
};

/**
 * Official `shurjopay` npm SDK adapter (sandbox only).
 *
 * The SDK is CommonJS and has no request timeouts, so every call is bounded here and configured with a
 * fresh instance per operation. Raw SDK/Axios errors and responses are never returned or logged: only
 * bounded reason codes and the fields this integration needs survive normalisation.
 */
export class ShurjoPayProvider implements PaymentProvider {
    public readonly id = "shurjopay" as const;
    public readonly displayName = "ShurjoPay";
    public readonly environment = "sandbox" as const;
    public readonly capabilities: PaymentProviderCapabilities = {
        initiation: true,
        verification: true,
        // The official Node SDK exposes no cancel API; the hosted checkout handles cancellation.
        cancellation: false,
        // ShurjoPay returns the customer by browser redirect; no signed webhook is supported here.
        webhooks: false,
        currencies: ["BDT"],
        sandboxOnly: true,
    };

    constructor(
        private readonly config: ShurjoPayConfig | null = shurjopayConfigFromEnv(),
        private readonly sdkFactory: ShurjoPaySdkFactory = () => spFactory(),
        private readonly timeoutMs: number = default_timeout_ms,
    ) {}

    public isConfigured(): boolean {
        return Boolean(this.config && isSandboxEndpoint(this.config.endpoint));
    }

    private requireConfig(): ShurjoPayConfig {
        const config = this.config;
        if (!config || !isSandboxEndpoint(config.endpoint)) {
            throw new PaymentProviderUnavailableError("not_configured");
        }
        return config;
    }

    private sdk(): { sdk: ShurjoPaySdk; config: ShurjoPayConfig } {
        const config = this.requireConfig();
        let sdk: ShurjoPaySdk;
        try {
            sdk = this.sdkFactory();
            sdk.config(
                config.endpoint,
                config.username,
                config.credential,
                config.prefix,
                config.returnUrl,
            );
        } catch {
            throw new PaymentProviderUnavailableError("configuration_error");
        }
        return { sdk, config };
    }

    public async initiatePayment(
        input: PaymentInitiationRequest,
    ): Promise<PaymentInitiationResult> {
        const { sdk, config } = this.sdk();
        const timeout = Math.min(this.timeoutMs, config.timeoutMs);
        const raw = await withTimeout<unknown>(timeout, (resolve, reject) => {
            sdk.makePayment(
                {
                    amount: formatBdtMinor(input.amountMinor),
                    currency: input.currency,
                    order_id: input.orderId,
                    customer_name: input.customer.name,
                    customer_address: input.customer.address,
                    customer_phone: input.customer.phone,
                    customer_city: input.customer.city,
                    customer_post_code: input.customer.postCode,
                    client_ip: input.clientIp,
                    customer_email: input.customer.email,
                },
                resolve,
                () => reject("provider_error"),
            );
        });
        return normalizeInitiation(raw, input);
    }

    public async verifyPayment(
        input: PaymentVerificationRequest,
    ): Promise<PaymentVerificationResult> {
        const { sdk, config } = this.sdk();
        const timeout = Math.min(this.timeoutMs, config.timeoutMs);
        const raw = await withTimeout<unknown>(timeout, (resolve, reject) => {
            sdk.verifyPayment(input.providerOrderId, resolve, () => reject("provider_error"));
        });
        return normalizeVerification(raw, input);
    }
}

/** Default application provider: configured from validated env, sandbox-only, no live fallback. */
export const shurjopaySandboxProvider = new ShurjoPayProvider();
