/** Event name → the only metadata keys that may be stored for it (AUDIT-05). */
export const audit_event_metadata = {
    "staff.login_succeeded": ["sessionId", "method"],
    "staff.login_failed": ["reason"],
    "staff.two_factor_enabled": [],
    "staff.two_factor_failed": ["reason"],
    "staff.two_factor_recovery_used": ["remaining"],
    "staff.two_factor_reset": ["revokedSessions"],
    "staff.logout": ["sessionId"],
    "staff.logout_all_devices": ["revokedSessions"],
    "staff.session_revoked": ["sessionId"],
    "staff.invite_sent": ["role"],
    "staff.invite_resent": ["role"],
    "staff.invite_expired": ["role"],
    "staff.invite_accepted": ["role"],
    "staff.password_reset_requested": [],
    "staff.password_reset_completed": ["revokedSessions"],
    "staff.role_changed": ["changedFields", "fromRole", "toRole", "revokedSessions"],
    "staff.suspended": ["changedFields", "fromStatus", "toStatus", "revokedSessions"],
    "staff.reactivated": ["changedFields", "fromStatus", "toStatus"],
    "review.created": ["type", "version", "status"],
    "review.scope.updated": ["changedFields", "version", "status"],
    "review.assigned": ["fromOwnerId", "toOwnerId", "version"],
    // N-EST-01: a stale price may still be approved, so the decision has to say so.
    "review.approved": ["fromStatus", "toStatus", "version", "estimateStale"],
    "review.returned": ["fromStatus", "toStatus", "version"],
    // M8 / N-VET-01 Q7: verification is a staff decision about a customer, so it is audited end to end.
    "verification.applied": ["version", "fromStatus", "toStatus", "documents"],
    "verification.check_changed": ["changedFields", "fromStatus", "toStatus", "version"],
    "verification.note_added": ["version"],
    "verification.reference_called": ["outcome", "index"],
    "verification.decided": [
        "decision",
        "fromStatus",
        "toStatus",
        "fromTier",
        "toTier",
        "reason",
        "version",
    ],
    "verification.rule_changed": ["key", "fromMode", "toMode", "version"],
    "verification.document_added": ["documentId", "version"],
    "verification.document_removed": ["documentId", "version"],
    // M9-T03 / N-AI-02: the library is versioned and immutable once published, so every draft edit and
    // every publish is audited. A published checksum is the fact that makes an old estimate explainable.
    "library.feature_created": ["key", "version"],
    "library.feature_updated": ["key", "version", "fromVersion"],
    "library.feature_removed": ["key"],
    "library.published": ["version", "itemCount", "checksum"],
    // M9-T04: a rate card is money. Saving a draft and publishing a card are both audited.
    "ai.settings_updated": ["changedFields", "fromVersion", "version"],
    "ai.config_proposed": ["version", "checksum"],
    "ai.proposal_discarded": ["version"],
    "ai.evaluation_recorded": ["configVersion", "precision", "recall", "cases"],
    "ai.config_live": ["version", "previousVersion", "precision", "recall"],
    "ai.golden_case_added": ["number"],
    "ai.golden_case_archived": ["number"],
    "settings.consent_updated": ["version", "fromVersion"],
    "crm.lead_created": ["kind", "source"],
    "crm.lead_matched": ["kind", "source"],
    "crm.stage_changed": ["from", "to"],
    "crm.owner_changed": ["assigned"],
    "crm.message_logged": ["channel"],
    "crm.reminder_logged": ["channel"],
    "crm.task_added": ["dueHours"],
    "crm.task_done_changed": ["done"],
    "crm.note_saved": ["length"],
    "crm.outcome_set": ["outcome", "reason"],
    "crm.estimate_refreshed": [],
    "consultation.booked": ["channel", "questions"],
    // P6 (M-06): every marketplace staff action is audited with its reason.
    "marketplace.project_held": ["from", "reason"],
    "marketplace.project_released": ["to"],
    "marketplace.project_removed": ["from", "reason", "closedBids"],
    "marketplace.bid_hidden": ["from", "reason"],
    "marketplace.bid_restored": ["to"],
    "marketplace.bid_removed": ["reason"],
    "marketplace.flag_resolved": ["action", "strikes", "reason"],
    "sponsorship.approved": ["categories"],
    "sponsorship.rejected": ["reason"],
    "sponsorship.stopped": ["reason"],
    // P7 (D-12): delivery operations and review moderation.
    "delivery.change_note_added": ["length"],
    "delivery.change_nudged": [],
    "dispute.asked": ["who"],
    "dispute.decided": ["kind", "agencyPercent", "reason"],
    "marketplace.review_published": [],
    "marketplace.review_hidden": ["from", "reason"],
    "marketplace.review_restored": ["to"],
    "marketplace.review_removed": ["reason"],
    "consultation.reassigned": [],
    "consultation.outcome_logged": ["answered", "questions"],
    "library.mapped": ["libraryVersion", "strong", "weak"],
    "rate_card.updated": ["version", "fromVersion"],
    "rate_card.published": ["version", "checksum"],
    // M9-T05: a preview writes nothing, but recording which library version a number came from is what lets a
    // quoted estimate be explained later.
    // M9-T11: an estimate snapshot was issued — which pack, library and rate card version it is pinned to.
    "estimate.snapshot_created": [
        "briefId",
        "number",
        "scopePackNumber",
        "libraryVersion",
        "rateCardVersion",
        "gate",
        "score",
        "expiresAt",
    ],
    "estimate.previewed": ["libraryVersion", "featureCount", "gate"],
    // M9-T06: the brief is the customer's own text. Only ids, counts and language are recorded — never the text.
    "brief.created": ["briefId", "language"],
    "brief.updated": ["briefId", "version"],
    "brief.submitted": ["briefId", "version"],
    "brief.deleted": ["briefId"],
    "brief.anonymised": ["briefs"],
    // M9-T09: what the customer answered and what the server derived from it — counts and ids, never the answers.
    "scope.derived": ["briefId", "version", "items", "openQuestions"],
    // M9-T10: a Scope Pack version was locked — which version, what it holds and which one it supersedes.
    "scope_pack.locked": ["briefId", "number", "items", "features", "openQuestions", "supersedes"],
    // M4-T10 / N-CAL-01: the business calendar decides when an SLA clock runs, so every save is audited.
    "settings.calendar_updated": ["changedFields", "fromVersion", "version"],
    "user.signed_up": ["role", "method"],
    "user.email_verified": ["sessionId"],
    "user.login_succeeded": ["sessionId", "remember", "method"],
    "user.google_linked": [],
    "user.google_linked_and_activated": ["role"],
    "user.login_failed": ["reason"],
    "user.logout": ["sessionId"],
    "user.logout_all_devices": ["revokedSessions"],
    "user.password_reset_requested": [],
    "user.password_reset_completed": ["revokedSessions"],
    "user.password_changed": ["revokedSessions"],
    "user.session_revoked": ["sessionId"],
    "user.profile_updated": ["fields"],
    "user.agency_rates_updated": ["version", "fromVersion"],
    // X-AUTH-05: suspension is reversible and always carries a reason, so both edges are audited.
    "user.suspended": ["changedFields", "fromStatus", "toStatus", "revokedSessions", "reason"],
    "user.reinstated": ["changedFields", "fromStatus", "toStatus", "reason"],
    "user.deletion_requested": ["method"],
    "user.deletion_cancelled": ["reason"],
    "user.account_erased": [],
    "user.export_requested": [],
    "user.export_downloaded": [],
} as const satisfies Record<string, readonly string[]>;

export type AuditEvent = keyof typeof audit_event_metadata;

export const audit_events = Object.keys(audit_event_metadata) as AuditEvent[];

export const audit_categories = ["staff", "customer"] as const;
export type AuditCategory = (typeof audit_categories)[number];

export const categoryOf = (event: AuditEvent): AuditCategory =>
    event.startsWith("user.") ? "customer" : "staff";

export const eventsInCategory = (category: AuditCategory): AuditEvent[] =>
    audit_events.filter((event) => categoryOf(event) === category);

export const audit_target_types = [
    "staff",
    "user",
    "review",
    "library",
    "rate_card",
    "settings",
    "ai",
    "crm_lead",
    "consultation",
    "project",
    "bid",
    "flag",
    "campaign",
    "change_request",
    "dispute",
    "client_review",
] as const;
export type AuditTargetType = (typeof audit_target_types)[number];
