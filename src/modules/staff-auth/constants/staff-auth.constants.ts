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
/** Spent and expired tokens linger this long so expiry can be audited before the TTL index removes them. */
export const staff_token_retention_seconds = 7 * 86_400;

export const staff_token_purposes = ["invite", "password_reset"] as const;
export type StaffTokenPurpose = (typeof staff_token_purposes)[number];

export const session_last_seen_write_interval_ms = 60_000;

export const login_failures_before_delay = 3;
export const login_max_delay_ms = 30_000;
export const login_attempt_memory_ms = 3_600_000;

export const login_ip_window_ms = 15 * 60_000;
export const login_ip_max_failures = 5;

export const role_labels: Readonly<Record<StaffRole, string>> = {
    admin: "Admin",
    analyst: "Analyst",
    finance: "Finance",
    support: "Support",
};

export const password_reset_cooldown_ms = 60_000;

export const staff_token_ip_window_ms = 15 * 60_000;
export const staff_token_ip_max_requests = 10;
export const password_forgot_ip_max_requests = 5;

export const two_factor_issuer = "ScopeWise Admin";
export const two_factor_verify_challenge_ttl_ms = 5 * 60_000;
export const two_factor_enroll_challenge_ttl_ms = 15 * 60_000;
export const two_factor_max_attempts = 5;
export const recovery_code_count = 10;
