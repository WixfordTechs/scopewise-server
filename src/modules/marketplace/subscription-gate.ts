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

export interface SubscriptionGate {
    canBid(agencyId: string): Promise<SubscriptionDecision>;
    /** R4-06: sending a quote to the agency's own client asks the same entitlement question as bidding. */
    canQuote(agencyId: string): Promise<SubscriptionDecision>;
}

export const subscriptionGate: SubscriptionGate = {
    canBid: () => Promise.resolve({ allowed: true }),
    canQuote: () => Promise.resolve({ allowed: true }),
};
