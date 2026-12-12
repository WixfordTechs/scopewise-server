export const staff_roles = ["admin", "analyst", "finance", "support"] as const;
export type StaffRole = (typeof staff_roles)[number];

export const staff_statuses = ["invited", "active", "suspended"] as const;
export type StaffStatus = (typeof staff_statuses)[number];

export const staff_permissions = [
    "review",
    "approve",
    "vet",
    "library",
    "moderate",
    "sponsor",
    "revenue",
    "payouts",
    "fees",
    "crm",
    "staff",
    "audit",
    "settings",
] as const;
export type StaffPermission = (typeof staff_permissions)[number];

export const role_permissions: Readonly<Record<StaffRole, readonly StaffPermission[]>> = {
    admin: staff_permissions,
    analyst: ["review", "vet", "library"],
    finance: ["revenue"],
    support: ["moderate", "crm"],
};

export const hasPermission = (role: StaffRole, permission: StaffPermission): boolean =>
    role_permissions[role].includes(permission);

export const idle_timeout_options_minutes = [30, 60, 480, 720] as const;
export type IdleTimeoutMinutes = (typeof idle_timeout_options_minutes)[number];
export const default_idle_timeout_minutes: IdleTimeoutMinutes = 30;

export const session_absolute_lifetime_ms = 12 * 3_600_000;
export const invite_token_ttl_ms = 72 * 3_600_000;
export const password_reset_token_ttl_ms = 3_600_000;

export const staff_token_purposes = ["invite", "password_reset"] as const;
export type StaffTokenPurpose = (typeof staff_token_purposes)[number];
