/**
 * Whether an agency's subscription lets it bid (M11-T01, owner answer D4).
 *
 * There is no billing yet, so the gate is **off**: every agency that is allowed to bid may bid. The interface is
 * here so the place bid command already asks the question; the billing phase replaces this one function with a
 * real entitlement check and nothing else in the bid flow changes.
 */
export interface SubscriptionDecision {
    readonly allowed: boolean;
    readonly reason?: string;
}

export interface SubscriptionStatus {
    /** False until a payment provider and billing lifecycle exist (R6-09). */
    readonly billingConfigured: false;
    /** No paid plan can be active while billing is not connected. */
    readonly paidEntitlement: false;
    /** D4: the launch gate is deliberately off, not a granted paid entitlement. */
    readonly gate: "off";
    readonly allowed: true;
    readonly basis: "D4";
    readonly reason: string;
}

export interface SubscriptionGate {
    canBid(agencyId: string): Promise<SubscriptionDecision>;
    /** R4-06: sending a quote to the agency's own client asks the same entitlement question as bidding. */
    canQuote(agencyId: string): Promise<SubscriptionDecision>;
    /** The honest state a frontend may show without inventing a paid plan. */
    status(agencyId: string): Promise<SubscriptionStatus>;
}

const pending_billing_status: SubscriptionStatus = {
    billingConfigured: false,
    paidEntitlement: false,
    gate: "off",
    allowed: true,
    basis: "D4",
    reason: "Subscription billing is not connected yet. No paid entitlement is active; quote and bid tools are open under the D4 launch decision.",
};

export const subscriptionGate: SubscriptionGate = {
    canBid: () => Promise.resolve({ allowed: true }),
    canQuote: () => Promise.resolve({ allowed: true }),
    status: () => Promise.resolve({ ...pending_billing_status }),
};
