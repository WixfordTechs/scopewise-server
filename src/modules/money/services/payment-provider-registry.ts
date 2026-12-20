import type { PaymentProvider } from "@modules/money/services/payment-provider.js";
import { shurjopaySandboxProvider } from "@modules/money/providers/shurjopay.provider.js";

let active: PaymentProvider = shurjopaySandboxProvider;

/** The provider used by the payment service; defaults to the sandbox-only ShurjoPay adapter. */
export const activePaymentProvider = (): PaymentProvider => active;

/** Test-only override so DB/integration tests can use deterministic fake provider outcomes. */
export const setPaymentProviderForTests = (provider: PaymentProvider | null): void => {
    active = provider ?? shurjopaySandboxProvider;
};
