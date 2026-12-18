/** The life of an agency's own-client quote (R4-06, draft §8). Every move is a command, never a field edit. */
export const quote_statuses = [
    "draft",
    "waiting",
    "client_replied",
    "agreement",
    "active",
] as const;
export type QuoteStatus = (typeof quote_statuses)[number];

/** How long a private client link works before it has to be reissued (X-AUTH-04). */
export const quote_link_days = 14;
/** A quote is a proposal, not a backlog: these keep one readable. */
export const quote_features_max = 40;
export const quote_versions_max = 20;
/** The marketplace is BDT-only at launch (X-FIN-04). */
export const quote_currency = "BDT" as const;
