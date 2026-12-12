export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export interface EmailPolicyConfig {
    readonly isProduction: boolean;
    readonly allowedDomains: readonly string[];
}

const normalizeDomain = (domain: string): string => domain.trim().toLowerCase().replace(/^@/, "");

/** Outside production any email is accepted. In production `*` allows all, otherwise the domain must be listed. */
export const isStaffEmailAllowed = (email: string, config: EmailPolicyConfig): boolean => {
    if (!config.isProduction) return true;
    const domain = normalizeEmail(email).split("@")[1];
    if (!domain) return false;
    return config.allowedDomains
        .map(normalizeDomain)
        .some((allowed) => allowed === "*" || allowed === domain);
};
