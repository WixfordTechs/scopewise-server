/**
 * The legal pages the platform publishes (X-POL-01, S-01). Text is written by the owner's legal adviser in Settings;
 * engineering never ships real legal copy, so nothing is published until an admin does it.
 */
export const legal_pages = ["privacy", "terms", "ranking", "fees", "nda"] as const;
export type LegalPageKey = (typeof legal_pages)[number];

export const legal_titles: Readonly<Record<LegalPageKey, string>> = {
    privacy: "Privacy Policy",
    terms: "Terms of Service",
    ranking: "How ranking works",
    fees: "Fee rules",
    nda: "NDA template",
};
