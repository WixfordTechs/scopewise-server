export const user_roles = ["client", "agency"] as const;
export type UserRole = (typeof user_roles)[number];

export const user_statuses = ["pending", "active", "suspended"] as const;
export type UserStatus = (typeof user_statuses)[number];

/** Remember me: 30 days. Otherwise the session ends with the browser, at most 12 hours. */
export const remembered_session_lifetime_ms = 30 * 86_400_000;
export const short_session_lifetime_ms = 12 * 3_600_000;
export const session_idle_timeout_ms = 7 * 86_400_000;
export const session_last_seen_write_interval_ms = 60_000;

/** Draft documents: the label changes when legal approves the real texts. */
export const current_terms_version = "draft-1";
