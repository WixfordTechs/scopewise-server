export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export interface EmailPolicyConfig {
    readonly isProduction: boolean;
    readonly allowedDomains: readonly string[];
}

export const isStaffEmailAllowed = (email: string, config: EmailPolicyConfig): boolean => {
    if (!config.isProduction) return true;
    const domain = normalizeEmail(email).split("@")[1];
    if (!domain) return false;
    return config.allowedDomains.some((allowed) => allowed.toLowerCase() === domain);
};
