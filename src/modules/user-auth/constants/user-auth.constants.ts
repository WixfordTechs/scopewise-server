export const user_roles = ["client", "agency"] as const;
export type UserRole = (typeof user_roles)[number];

export const user_statuses = ["pending", "active", "suspended", "deleted"] as const;
export type UserStatus = (typeof user_statuses)[number];

/** Remember me: 30 days. Otherwise the session ends with the browser, at most 12 hours. */
export const remembered_session_lifetime_ms = 30 * 86_400_000;
export const short_session_lifetime_ms = 12 * 3_600_000;
export const session_idle_timeout_ms = 7 * 86_400_000;
export const session_last_seen_write_interval_ms = 60_000;

/** Draft documents: the label changes when legal approves the real texts. */
export const current_terms_version = "draft-1";

export const verification_code_length = 6;
export const verification_code_ttl_ms = 10 * 60_000;
export const verification_max_attempts = 5;
export const verification_resend_cooldown_ms = 30_000;
export const verification_max_sends_per_window = 5;
export const verification_window_ms = 3_600_000;

export const login_failures_before_delay = 3;
export const login_max_delay_ms = 30_000;
export const login_attempt_memory_ms = 3_600_000;

export const ip_window_ms = 15 * 60_000;
export const login_ip_max_failures = 5;
export const signup_ip_max_requests = 10;
export const verify_ip_max_requests = 10;
export const resend_ip_max_requests = 5;

export const password_reset_ttl_ms = 3_600_000;
export const password_reset_cooldown_ms = 60_000;
export const forgot_ip_max_requests = 5;
export const reset_ip_max_requests = 10;

export const user_languages = ["en", "bn"] as const;
export type UserLanguage = (typeof user_languages)[number];
export const week_starts = ["sat", "sun", "mon"] as const;
export type WeekStart = (typeof week_starts)[number];

/** DS-03: an account is erased this long after the request unless the user signs in. */
export const deletion_grace_ms = 14 * 86_400_000;
export const export_link_ttl_ms = 24 * 3_600_000;
export const export_request_cooldown_ms = 60_000;
export const export_activity_limit = 500;
export const account_ip_max_requests = 10;
export const erasure_batch_size = 50;
