/**
 * Provider-neutral payment vocabulary.
 *
 * Adding a provider means adding its adapter, its environment group in `src/config/env/schema.ts`,
 * its id here/configured list, and registering it in the payment provider registry. Core milestone,
 * project and marketplace rules never branch on a provider id.
 */
export const payment_provider_ids = ["shurjopay"] as const;
export type PaymentProviderId = (typeof payment_provider_ids)[number];

export const payment_environments = ["sandbox", "live"] as const;
export type PaymentEnvironment = (typeof payment_environments)[number];

/** Safe provider id pattern accepted from configuration and saved on a payment intent. */
export const payment_provider_id_pattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;
