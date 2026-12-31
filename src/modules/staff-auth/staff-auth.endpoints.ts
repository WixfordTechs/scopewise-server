import { z } from "zod";
import {
    staff_permissions,
    staff_roles,
    staff_statuses,
    type StaffPermission,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import { audit_categories, audit_events } from "@shared/audit/audit.events.js";
import type { audit_event_metadata } from "@shared/audit/audit.events.js";
import { auditQuerySchema } from "@modules/staff-auth/validations/staff-audit.validation.js";
import {
    deleteCustomerSchema,
    reinstateCustomerSchema,
    staffCustomerListSchema,
    staffCustomerQuerySchema,
    staffCustomerSchema,
    suspendCustomerSchema,
} from "@modules/user-auth/user-moderation.schemas.js";
import { overviewQuerySchema, overviewResponseSchema } from "@modules/overview/overview.schemas.js";
import {
    legalStaffSchema,
    publishLegalSchema,
    saveLegalDraftSchema,
} from "@modules/settings/legal.service.js";
import { settingsResponseSchema } from "@modules/settings/settings.schemas.js";
import {
    bookConsultationSchema,
    consultationOutcomeSchema,
    consultationsSnapshotSchema,
    createLeadSchema,
    crmSnapshotSchema,
    leadDetailSchema,
    messageSchema,
    noteSchema,
    outcomeSchema,
    ownerSchema,
    reassignConsultationSchema,
    reminderSchema,
    stageSchema,
    taskDoneSchema,
    taskSchema,
} from "@modules/crm/crm.schemas.js";
import {
    moneySettingsViewSchema,
    saveMoneySettingsSchema,
} from "@modules/money/services/money-settings.service.js";
import { agencyProfileSchema } from "@modules/profile/profile.schemas.js";
import {
    feesSnapshotSchema,
    fundsQuerySchema,
    fundsSnapshotSchema,
    paymentsSnapshotSchema,
    refundListSchema,
    refundViewSchema,
    settlementCreateSchema,
    settlementListSchema,
    settlementViewSchema,
    statementImportDetailSchema,
    statementImportListSchema,
    statementImportSchema,
    statementRowSchema,
    statementRowsQuerySchema,
    payoutNoteSchema,
    resolveSchema,
    revenueSnapshotSchema,
    scheduleFeeSchema,
    statementSchema,
} from "@modules/money/money.schemas.js";
import {
    askSchema,
    changeRequestsSnapshotSchema,
    staffCursorQuerySchema,
    decideSchema,
    disputesSnapshotSchema,
    noteSchema as changeRequestNoteSchema,
    reviewHideSchema,
} from "@modules/delivery/delivery.schemas.js";
import {
    campaignReasonSchema,
    emptyBodySchema,
    flagThreadSchema,
    hideBidSchema,
    moderationSnapshotSchema,
    projectReasonSchema,
    resolveFlagSchema,
    sponsorshipSnapshotSchema,
} from "@modules/marketplace/marketplace.schemas.js";
import { consentSchema, saveConsentSchema } from "@modules/crm/services/consent.service.js";
import { documentFileSchema, documentQuerySchema } from "@modules/documents/documents.schemas.js";
import {
    estimateRulesSnapshotSchema,
    estimateRulesVersionSchema,
    publishEstimateRulesSchema,
    saveEstimateRulesSchema,
} from "@modules/estimate/estimate-rules.schemas.js";
import { agencyRateCardSchema } from "@modules/rates/rate-card.schemas.js";
import { calendarSnapshotSchema, saveCalendarSchema } from "@modules/calendar/calendar.schemas.js";
import {
    aiSnapshotSchema,
    aiStateVersionSchema,
    createGoldenCaseSchema,
    goldenCasesPageSchema,
    goldenCasesQuerySchema,
    proposeAiSchema,
    saveAiSettingsSchema,
} from "@modules/ai/ai.schemas.js";
import {
    notificationFeedQuerySchema,
    notificationFeedSchema,
    notificationReadAllReceiptSchema,
    notificationReadReceiptSchema,
} from "@modules/notifications/notifications.schemas.js";
import {
    approveReviewSchema,
    createReviewSchema,
    returnReviewSchema,
    reviewActionReceiptSchema,
    reviewDetailSchema,
    reviewListQuerySchema,
    reviewListSchema,
    reviewOptionsSchema,
    reviewSummaryCountsSchema,
    saveReviewSchema,
} from "@modules/review/review.schemas.js";
import { searchQuerySchema, searchResponseSchema } from "@modules/search/search.schemas.js";
import {
    addVerificationNoteSchema,
    assignVerificationSchema,
    setEligibilityRuleSchema,
    verificationDetailSchema,
    verificationNoteSchema,
    verificationQueueSchema,
    verificationRulesSchema,
    verificationSummaryCountsSchema,
} from "@modules/verification/verification.staff.schemas.js";
import {
    addVerificationReferenceSchema,
    reviewVerificationDocumentSchema,
    setReferenceStatusSchema,
    setVerificationChecksSchema,
    verificationApplicationSchema,
    verificationDecisionSchema,
} from "@modules/verification/verification.schemas.js";
import {
    eligibility_keys,
    eligibility_modes,
} from "@modules/verification/verification.constants.js";
import {
    estimatePreviewResponseSchema,
    estimatePreviewSchema,
} from "@modules/estimate/estimate.schemas.js";
import {
    publishRateCardSchema,
    rateCardSnapshotSchema,
    rateCardVersionEntrySchema,
    rateCardVersionsQuerySchema,
    saveRateCardSchema,
} from "@modules/rates/rate-card.schemas.js";
import {
    createLibraryFeatureSchema,
    libraryFeatureSchema,
    mapBriefResponseSchema,
    mapBriefSchema,
    librarySnapshotSchema,
    libraryVersionDetailSchema,
    libraryVersionEntrySchema,
    libraryVersionsQuerySchema,
    publishLibrarySchema,
    removeLibraryFeatureSchema,
    updateLibraryFeatureSchema,
} from "@modules/library/library.schemas.js";
import {
    loginSchema,
    twoFactorCodeSchema,
    twoFactorStartSchema,
} from "@modules/staff-auth/validations/staff-auth.validation.js";
import {
    changeRoleSchema,
    preferencesSchema,
} from "@modules/staff-auth/validations/staff-management.validation.js";
import {
    acceptInvitationSchema,
    forgotPasswordSchema,
    inspectInvitationSchema,
    inviteStaffSchema,
    resetPasswordSchema,
} from "@modules/staff-auth/validations/staff-token.validation.js";

/** Who may call an endpoint. Every staff endpoint also requires the BFF key. */
export type EndpointAccess =
    | { readonly kind: "public" }
    | { readonly kind: "session" }
    | { readonly kind: "permission"; readonly permission: StaffPermission };

/**
 * Repeat behaviour of a command (Part H I1–I2, approved 2026-12-14).
 *
 * A non-GET route must declare this at compile time: either it is protected by an
 * idempotency key with a domain guard, or it declares why it does not need one. A new
 * admin mutation therefore cannot be mounted without an explicit answer.
 */
export type IdempotencyScope =
    | { readonly kind: "none"; readonly reason: string }
    | { readonly kind: "required"; readonly domainGuard: string };

/** A command whose repeat is safe without a key; the reason is mandatory documentation. */
const repeatable = (reason: string): IdempotencyScope => ({ kind: "none", reason });

/**
 * Which audit events a command writes (AUDIT-01, approved).
 *
 * Every mutating route must declare this. A permission-gated mutation may not use
 * `none`: a privileged change that writes no audit event is a defect, not a choice.
 * The names are checked against the registered allow-list (`audit.events.ts`), so a
 * route cannot invent an event that has no approved metadata shape.
 */
export type AuditScope =
    | {
          readonly kind: "events";
          readonly events: readonly (keyof typeof audit_event_metadata)[];
      }
    | { readonly kind: "none"; readonly reason: string };

interface StaffEndpointBase {
    /** Relative to `/api/v1/staff`, OpenAPI style (`{param}`). */
    readonly path: string;
    readonly tag:
        | "Staff auth"
        | "Staff management"
        | "Audit log"
        | "Overview"
        | "Platform settings"
        | "Notifications"
        | "Global search"
        | "Review queue"
        | "Verification"
        | "Feature Library"
        | "Rate card"
        | "Estimation rules"
        | "Estimation"
        | "Customer accounts"
        | "AI cost & quality"
        | "CRM"
        | "Consultations"
        | "Marketplace moderation"
        | "Sponsorship"
        | "Change requests"
        | "Disputes"
        | "Funds"
        | "Revenue"
        | "Fees"
        | "Payments";
    readonly summary: string;
    readonly access: EndpointAccess;
    readonly body?: z.ZodType;
    readonly query?: z.ZodObject;
    readonly success: {
        readonly status: 200 | 201 | 202 | 204;
        readonly data?: z.ZodType;
        readonly description: string;
    };
    readonly errors: readonly (400 | 401 | 403 | 404 | 409 | 412 | 429 | 503)[];
}

/**
 * A GET is naturally repeatable and declares nothing.
 * Every mutating method must declare its `idempotency` scope (Part H I1).
 */
export type StaffEndpoint =
    | (StaffEndpointBase & { readonly method: "get" })
    | (StaffEndpointBase & {
          readonly method: "post" | "patch" | "delete";
          readonly idempotency: IdempotencyScope;
          readonly audit: AuditScope;
      });

const iso = z.iso.datetime();
const role = z.enum(staff_roles);
const permission = z.enum(staff_permissions);

const profile = z.object({
    id: z.string(),
    email: z.string(),
    name: z.string().nullable(),
    role,
    permissions: z.array(permission),
    sessionIdleMinutes: preferencesSchema.shape.sessionIdleMinutes,
    twoFactorEnabled: z.boolean(),
});

const signedIn = z.object({ token: z.string(), sessionExpiresAt: iso, staff: profile });

const twoFactorChallenge = z.object({
    twoFactorRequired: z.literal(true),
    mode: z.enum(["verify", "enroll"]),
    challengeToken: z.string(),
});

const member = z.object({
    id: z.string(),
    email: z.string(),
    name: z.string().nullable(),
    role,
    status: z.enum(staff_statuses),
    twoFactorEnabled: z.boolean(),
    lastLoginAt: iso.nullable(),
    lastActiveAt: iso.nullable(),
    createdAt: iso,
});

const invitation = z.object({
    id: z.string(),
    email: z.string(),
    role,
    status: z.enum(staff_statuses),
    emailDelivered: z.boolean(),
});

const activeSession = z.object({
    id: z.string(),
    staffId: z.string(),
    staffName: z.string().nullable(),
    staffEmail: z.string(),
    userAgent: z.string().nullable(),
    createdAt: iso,
    lastSeenAt: iso,
    current: z.boolean(),
});

const auditPerson = z.object({
    id: z.string().nullable(),
    name: z.string().nullable(),
    email: z.string().nullable(),
});

const auditEntry = z.object({
    id: z.string(),
    at: iso,
    event: z.enum(audit_events),
    category: z.enum(audit_categories),
    actor: auditPerson.nullable(),
    target: auditPerson.extend({ type: z.string() }).nullable(),
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
    requestId: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()),
});

const need = (p: StaffPermission): EndpointAccess => ({ kind: "permission", permission: p });
const session: EndpointAccess = { kind: "session" };
const open: EndpointAccess = { kind: "public" };

export const staff_endpoints: readonly StaffEndpoint[] = [
    {
        method: "post",
        path: "/auth/login",
        tag: "Staff auth",
        summary: "Sign in with email and password",
        access: open,
        idempotency: repeatable(
            "Authentication attempt: a repeat issues a fresh session by design; there is no business effect to deduplicate.",
        ),
        audit: { kind: "events", events: ["staff.login_succeeded", "staff.login_failed"] },
        body: loginSchema,
        success: {
            status: 200,
            description:
                "Signed in (the BFF stores the token in its session cookie), or a second step is required first",
            data: z.union([signedIn, twoFactorChallenge]),
        },
        errors: [400, 401, 429, 503],
    },
    {
        method: "post",
        path: "/auth/2fa/enroll/start",
        tag: "Staff auth",
        summary: "Get the authenticator secret for first-time two-factor setup",
        access: open,
        idempotency: repeatable(
            "Rotates the pending enrolment secret; sending it again is an explicit restart.",
        ),
        audit: {
            kind: "none",
            reason: "Creates a pending enrolment challenge only; no account state changes, so there is no registered event to write.",
        },
        body: twoFactorStartSchema,
        success: {
            status: 200,
            description: "Secret and otpauth link to add to an authenticator app",
            data: z.object({ secret: z.string(), otpauthUrl: z.string() }),
        },
        errors: [400, 401, 429, 503],
    },
    {
        method: "post",
        path: "/auth/2fa/enroll/confirm",
        tag: "Staff auth",
        summary: "Confirm the first code, turn on two-factor and sign in",
        access: open,
        idempotency: repeatable(
            "Consumes a single-use challenge token, so a replay cannot succeed.",
        ),
        audit: { kind: "events", events: ["staff.two_factor_enabled", "staff.login_succeeded"] },
        body: twoFactorCodeSchema,
        success: {
            status: 200,
            description: "Signed in; the recovery codes are shown once and never again",
            data: signedIn.extend({ recoveryCodes: z.array(z.string()) }),
        },
        errors: [400, 401, 429, 503],
    },
    {
        method: "post",
        path: "/auth/2fa/verify",
        tag: "Staff auth",
        summary: "Finish sign-in with an authenticator or recovery code",
        access: open,
        idempotency: repeatable(
            "Consumes a single-use challenge token, so a replay cannot succeed.",
        ),
        audit: {
            kind: "events",
            events: [
                "staff.login_succeeded",
                "staff.two_factor_failed",
                "staff.two_factor_recovery_used",
            ],
        },
        body: twoFactorCodeSchema,
        success: { status: 200, description: "Signed in", data: signedIn },
        errors: [400, 401, 429, 503],
    },
    {
        method: "get",
        path: "/auth/me",
        tag: "Staff auth",
        summary: "Current staff member and session expiry",
        access: session,
        success: {
            status: 200,
            description: "Current profile",
            data: profile.extend({ sessionExpiresAt: iso, idleExpiresAt: iso }),
        },
        errors: [401, 503],
    },
    {
        method: "patch",
        path: "/auth/me/preferences",
        tag: "Staff auth",
        summary: "Set your own idle timeout",
        access: session,
        idempotency: repeatable("Idempotent set: repeating the same idle timeout is a no-op."),
        audit: {
            kind: "none",
            reason: "Personal preference owned by the caller; not a privileged operation and no audit event is registered for it.",
        },
        body: preferencesSchema,
        success: {
            status: 200,
            description: "Saved",
            data: z.object({ sessionIdleMinutes: z.number() }),
        },
        errors: [400, 401, 503],
    },
    {
        method: "post",
        path: "/auth/logout",
        tag: "Staff auth",
        summary: "End the current session",
        access: session,
        idempotency: repeatable(
            "Naturally idempotent: repeating it revokes nothing and returns the same result.",
        ),
        audit: { kind: "events", events: ["staff.logout"] },
        success: { status: 204, description: "Session ended" },
        errors: [401, 503],
    },
    {
        method: "post",
        path: "/auth/logout-all",
        tag: "Staff auth",
        summary: "End every session of the current staff member",
        access: session,
        idempotency: repeatable(
            "Naturally idempotent: repeating it revokes nothing and returns the same result.",
        ),
        audit: { kind: "events", events: ["staff.logout_all_devices"] },
        success: { status: 204, description: "All sessions ended" },
        errors: [401, 503],
    },
    {
        method: "post",
        path: "/auth/invitations",
        tag: "Staff auth",
        summary: "Invite a staff member by email",
        access: need("staff"),
        idempotency: repeatable(
            "A staff record has at most one pending invitation (a repeat returns 409 and points at resend), so no second invitation is created.",
        ),
        audit: { kind: "events", events: ["staff.invite_sent"] },
        body: inviteStaffSchema,
        success: { status: 201, description: "Invitation created", data: invitation },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "post",
        path: "/auth/invitations/{staffId}/resend",
        tag: "Staff auth",
        summary: "Resend a pending invitation (invalidates the previous link)",
        access: need("staff"),
        idempotency: repeatable(
            "Explicitly the duplicate path: it invalidates the previous link and issues one new token.",
        ),
        audit: { kind: "events", events: ["staff.invite_resent"] },
        success: { status: 200, description: "Invitation resent", data: invitation },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/auth/invitations/inspect",
        tag: "Staff auth",
        summary: "Show who an invitation link is for",
        access: open,
        idempotency: repeatable("Read-only lookup of an invitation; no state changes."),
        audit: {
            kind: "none",
            reason: "Read-only lookup of who an invitation is for; no state changes and no event is registered for it.",
        },
        body: inspectInvitationSchema,
        success: {
            status: 200,
            description: "Invitation is valid",
            data: z.object({ email: z.string(), role }),
        },
        errors: [400, 429, 503],
    },
    {
        method: "post",
        path: "/auth/invitations/accept",
        tag: "Staff auth",
        summary: "Accept an invitation by choosing a name and password",
        access: open,
        idempotency: repeatable("Consumes a single-use invitation token."),
        audit: { kind: "events", events: ["staff.invite_accepted"] },
        body: acceptInvitationSchema,
        success: {
            status: 200,
            description: "Account activated",
            data: z.object({ email: z.string() }),
        },
        errors: [400, 429, 503],
    },
    {
        method: "post",
        path: "/auth/password/forgot",
        tag: "Staff auth",
        summary: "Request a password-reset email",
        access: open,
        idempotency: repeatable(
            "Rate-limited request whose repeat only re-sends the same intent; no state is created.",
        ),
        audit: { kind: "events", events: ["staff.password_reset_requested"] },
        body: forgotPasswordSchema,
        success: {
            status: 202,
            description: "Always the same answer, whether or not the email exists",
        },
        errors: [400, 429, 503],
    },
    {
        method: "post",
        path: "/auth/password/reset",
        tag: "Staff auth",
        summary: "Set a new password from a reset link",
        access: open,
        idempotency: repeatable("Consumes a single-use reset token."),
        audit: { kind: "events", events: ["staff.password_reset_completed"] },
        body: resetPasswordSchema,
        success: { status: 200, description: "Password updated; all sessions ended" },
        errors: [400, 429, 503],
    },
    {
        method: "get",
        path: "/members",
        tag: "Staff management",
        summary: "List staff members",
        access: need("staff"),
        success: { status: 200, description: "Members", data: z.array(member) },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/permissions",
        tag: "Staff management",
        summary: "Read-only role to permission matrix",
        access: need("staff"),
        success: {
            status: 200,
            description: "Fixed matrix",
            data: z.object({
                editable: z.literal(false),
                roles: z.array(role),
                permissions: z.array(permission),
                matrix: z.record(z.string(), z.array(permission)),
            }),
        },
        errors: [401, 403, 503],
    },
    {
        method: "patch",
        path: "/members/{staffId}/role",
        tag: "Staff management",
        summary: "Change a member's role (ends their sessions)",
        access: need("staff"),
        idempotency: repeatable(
            "Idempotent set: setting the role a member already has changes nothing.",
        ),
        audit: { kind: "events", events: ["staff.role_changed"] },
        body: changeRoleSchema,
        success: { status: 200, description: "Role updated", data: member },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/members/{staffId}/suspend",
        tag: "Staff management",
        summary: "Suspend a member (ends their sessions at once)",
        access: need("staff"),
        idempotency: repeatable(
            "Idempotent transition: a repeat returns 409 'already suspended' and changes nothing.",
        ),
        audit: { kind: "events", events: ["staff.suspended"] },
        success: { status: 200, description: "Account suspended", data: member },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/members/{staffId}/2fa/reset",
        tag: "Staff management",
        summary: "Reset a member's two-factor setup (they enrol again at next sign-in)",
        access: need("staff"),
        idempotency: repeatable(
            "Repeating leaves the account in the same state; the member enrols again at next sign-in.",
        ),
        audit: { kind: "events", events: ["staff.two_factor_reset"] },
        success: { status: 200, description: "Two-factor reset", data: member },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/members/{staffId}/reactivate",
        tag: "Staff management",
        summary: "Reactivate a suspended member",
        access: need("staff"),
        idempotency: repeatable(
            "Idempotent transition: a repeat on an active member changes nothing.",
        ),
        audit: { kind: "events", events: ["staff.reactivated"] },
        success: { status: 200, description: "Account reactivated", data: member },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/sessions",
        tag: "Staff management",
        summary: "List live staff sessions",
        access: need("staff"),
        success: { status: 200, description: "Sessions", data: z.array(activeSession) },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/users",
        tag: "Customer accounts",
        summary: "List customer accounts (moderation view)",
        access: need("moderate"),
        query: staffCustomerQuerySchema,
        success: {
            status: 200,
            description: "A page of accounts; `meta.cursor` fetches the next page",
            data: staffCustomerListSchema,
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "get",
        path: "/users/{userId}",
        tag: "Customer accounts",
        summary: "One customer account",
        access: need("moderate"),
        success: { status: 200, description: "The account", data: staffCustomerSchema },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "get",
        path: "/users/{userId}/agency-profile",
        tag: "Customer accounts",
        summary:
            "An agency's profile, including staff-only fields (shared by CRM, moderation and vetting)",
        access: need("moderate"),
        success: { status: 200, description: "The agency profile", data: agencyProfileSchema },
        errors: [401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/users/{userId}/suspend",
        tag: "Customer accounts",
        summary: "Suspend a customer account and end its sessions (reversible)",
        access: need("moderate"),
        idempotency: repeatable(
            "Idempotent transition: a repeat on a suspended account returns 409 and changes nothing.",
        ),
        audit: { kind: "events", events: ["user.suspended"] },
        body: suspendCustomerSchema,
        success: { status: 200, description: "Account suspended", data: staffCustomerSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/users/{userId}/reinstate",
        tag: "Customer accounts",
        summary: "Reinstate a suspended customer account",
        access: need("moderate"),
        idempotency: repeatable(
            "Idempotent transition: a repeat on an account that is not suspended returns 409.",
        ),
        audit: { kind: "events", events: ["user.reinstated"] },
        body: reinstateCustomerSchema,
        success: { status: 200, description: "Account reinstated", data: staffCustomerSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/users/{userId}/delete",
        tag: "Customer accounts",
        summary: "Erase a customer account immediately (DS-11, audited with its reason)",
        access: need("moderate"),
        idempotency: repeatable(
            "Idempotent transition: a repeat on an erased account returns 409 and changes nothing.",
        ),
        audit: { kind: "events", events: ["user.deleted_by_staff", "user.account_erased"] },
        body: deleteCustomerSchema,
        success: { status: 200, description: "Account erased", data: staffCustomerSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/audit",
        tag: "Audit log",
        summary: "Read audit events, newest first (admin only)",
        access: need("audit"),
        query: auditQuerySchema,
        success: {
            status: 200,
            description: "A page of events; `meta.cursor` fetches the next page",
            data: z.array(auditEntry),
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "delete",
        path: "/sessions/{sessionId}",
        tag: "Staff management",
        summary: "End another session",
        access: need("staff"),
        idempotency: repeatable("Idempotent delete: the second call finds no session."),
        audit: { kind: "events", events: ["staff.session_revoked"] },
        success: { status: 204, description: "Session ended" },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/overview",
        tag: "Overview",
        summary: "Overview dashboard metrics and funnels (analyst/admin variants, period filter)",
        access: need("review"),
        query: overviewQuerySchema,
        success: {
            status: 200,
            description:
                "Viewer, selected period, counted or ledger-derived KPIs, and truthful unavailable reasons where a definition or role is missing; no KPI is fabricated",
            data: overviewResponseSchema,
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "get",
        path: "/settings",
        tag: "Platform settings",
        summary: "Platform settings status (read-only; every section pending on its decision)",
        access: need("settings"),
        success: {
            status: 200,
            description:
                "Viewer and per-section pending status naming the owning decision; no setting value is served or editable yet",
            data: settingsResponseSchema,
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "get",
        path: "/settings/legal",
        tag: "Platform settings",
        summary: "Legal pages: the published version and the open draft of each",
        access: need("settings"),
        success: { status: 200, description: "All five legal pages", data: legalStaffSchema },
        errors: [400, 401, 403, 503],
    },
    {
        method: "patch",
        path: "/settings/legal/{page}/draft",
        tag: "Platform settings",
        summary: "Save the draft of a legal page (compare-and-set on its revision)",
        access: need("settings"),
        idempotency: {
            kind: "required",
            domainGuard: "Compare-and-set on the draft revision (0 = first draft).",
        },
        audit: { kind: "events", events: ["settings.legal_draft_saved"] },
        body: saveLegalDraftSchema,
        success: { status: 200, description: "All five legal pages", data: legalStaffSchema },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "post",
        path: "/settings/legal/{page}/publish",
        tag: "Platform settings",
        summary: "Publish the draft as a new immutable version",
        access: need("settings"),
        idempotency: {
            kind: "required",
            domainGuard: "The draft revision must match; publishing clears the draft.",
        },
        audit: { kind: "events", events: ["settings.legal_published"] },
        body: publishLegalSchema,
        success: { status: 200, description: "All five legal pages", data: legalStaffSchema },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "get",
        path: "/settings/calendar",
        tag: "Platform settings",
        summary: "Business calendar used by the SLA clock (working days, hours, holidays)",
        access: need("settings"),
        success: {
            status: 200,
            description:
                "The stored calendar, or the approved default (version 0, isDefault true) when nothing was saved",
            data: calendarSnapshotSchema,
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "patch",
        path: "/settings/calendar",
        tag: "Platform settings",
        summary: "Save the business calendar (versioned compare-and-set, idempotent command)",
        access: need("settings"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on the calendar's version (0 = first save, unique key): a replay finds the version it wrote or a conflict, never a silent overwrite.",
        },
        audit: { kind: "events", events: ["settings.calendar_updated"] },
        body: saveCalendarSchema,
        success: { status: 200, description: "The saved calendar", data: calendarSnapshotSchema },
        errors: [400, 401, 403, 409, 412, 503],
    },
    {
        method: "get",
        path: "/notifications",
        tag: "Notifications",
        summary: "Caller's own staff notification feed",
        access: session,
        query: notificationFeedQuerySchema,
        success: {
            status: 200,
            description:
                "Notifications addressed to the signed-in staff member only, newest first, with an opaque cursor and a true unread count",
            data: notificationFeedSchema,
        },
        errors: [400, 401, 503],
    },
    {
        method: "post",
        path: "/notifications/read-all",
        tag: "Notifications",
        summary: "Mark all of the caller's own notifications read",
        access: session,
        idempotency: repeatable(
            "Idempotent state set: only unread rows of the caller change, so a repeat updates nothing and returns updated 0.",
        ),
        audit: {
            kind: "none",
            reason: "Per-user read state of the caller's own bell (X-NOT-01): not a privileged change and no other person's data is touched.",
        },
        success: {
            status: 200,
            description: "How many rows moved from unread to read",
            data: notificationReadAllReceiptSchema,
        },
        errors: [401, 503],
    },
    {
        method: "patch",
        path: "/notifications/{notificationId}/read",
        tag: "Notifications",
        summary: "Mark one of the caller's own notifications read",
        access: session,
        idempotency: repeatable(
            "Idempotent state set: the first write wins and a repeat changes nothing.",
        ),
        audit: {
            kind: "none",
            reason: "Per-user read state of the caller's own bell (X-NOT-01): not a privileged change and no other person's data is touched.",
        },
        success: {
            status: 200,
            description: "The notification is read; the caller's unread count after the change",
            data: notificationReadReceiptSchema,
        },
        errors: [400, 401, 404, 503],
    },
    {
        method: "get",
        path: "/search",
        tag: "Global search",
        summary: "Permission-scoped admin search over existing identity records",
        access: session,
        query: searchQuerySchema,
        success: {
            status: 200,
            description:
                "Staff and customer identity matches the caller is permitted to see; domain entity types are pending",
            data: searchResponseSchema,
        },
        errors: [400, 401, 503],
    },
    {
        method: "get",
        path: "/reviews",
        tag: "Review queue",
        summary: "Review queue page (cursor paging, status/type/q filters, assignee=me)",
        access: need("review"),
        query: reviewListQuerySchema,
        success: {
            status: 200,
            description: "One page of the queue, oldest first by default with the _id tie-breaker",
            data: reviewListSchema,
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "get",
        path: "/verification/applications",
        tag: "Verification",
        summary: "One page of verification applications with the checks an analyst triages on",
        access: need("vet"),
        success: {
            status: 200,
            description: "A page of applications and the cursor for the next one",
            data: verificationQueueSchema,
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "get",
        path: "/verification/summary",
        tag: "Verification",
        summary: "Tab counters per application status, plus suspended",
        access: need("vet"),
        success: {
            status: 200,
            description: "Counts per status",
            data: verificationSummaryCountsSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/verification/rules",
        tag: "Verification",
        summary: "The six eligibility rules, with the documented default where nothing was changed",
        access: need("vet"),
        success: {
            status: 200,
            description: "Eligibility rules with versions",
            data: verificationRulesSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "patch",
        path: "/verification/rules/{key}",
        tag: "Verification",
        summary: "Set one eligibility rule to block, warn or off (versioned and audited)",
        access: need("vet"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on the rule's version: a replay either replays its result or finds a version it did not present.",
        },
        audit: { kind: "events", events: ["verification.rule_changed"] },
        body: setEligibilityRuleSchema,
        success: {
            status: 200,
            description: "The rule with its new version",
            data: z.object({
                key: z.enum(eligibility_keys),
                mode: z.enum(eligibility_modes),
                version: z.number().int().min(1),
            }),
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/verification/applications/{applicationId}",
        tag: "Verification",
        summary: "One application with documents, references, checks and the note history",
        access: need("vet"),
        success: {
            status: 200,
            description: "The application as the agency sees it, plus the staff conversation",
            data: verificationDetailSchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "patch",
        path: "/verification/applications/{applicationId}",
        tag: "Verification",
        summary:
            "Record check states and affiliation (first write moves the application to review)",
        access: need("vet"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on version: the same key replays the same check edit, and a stale version is a 409.",
        },
        audit: { kind: "events", events: ["verification.check_changed"] },
        body: setVerificationChecksSchema,
        success: {
            status: 200,
            description: "The application with the new checks and version",
            data: verificationApplicationSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/verification/applications/{applicationId}/assignee",
        tag: "Verification",
        summary:
            "Take an open application, hand it to another staff member, or clear the assignee (null)",
        access: need("vet"),
        idempotency: {
            kind: "none",
            reason: "Setting the assignee to the same value twice is the same state; a stale version is a 409.",
        },
        audit: { kind: "events", events: ["verification.assigned"] },
        body: assignVerificationSchema,
        success: {
            status: 200,
            description: "The application with its new assignee",
            data: verificationDetailSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/verification/applications/{applicationId}/decision",
        tag: "Verification",
        summary: "Approve, reject, ask for more information, or suspend (idempotent command)",
        access: need("vet"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on version plus the decided status: only an open application at the presented version can be decided.",
        },
        audit: { kind: "events", events: ["verification.decided"] },
        body: verificationDecisionSchema,
        success: {
            status: 200,
            description: "The decided application with its tier and new version",
            data: verificationApplicationSchema,
        },
        errors: [400, 401, 403, 404, 409, 412, 503],
    },
    {
        method: "get",
        path: "/verification/applications/{applicationId}/notes",
        tag: "Verification",
        summary: "The staff notes on an application, newest first",
        access: need("vet"),
        success: {
            status: 200,
            description: "The note history",
            data: z.object({ notes: z.array(verificationNoteSchema) }),
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/verification/applications/{applicationId}/notes",
        tag: "Verification",
        summary: "Append a staff note (append-only, idempotent command)",
        access: need("vet"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Notes are append-only; the same Idempotency-Key replays the first note instead of writing a second identical one.",
        },
        audit: { kind: "events", events: ["verification.note_added"] },
        body: addVerificationNoteSchema,
        success: {
            status: 201,
            description: "The stored note",
            data: verificationNoteSchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/verification/applications/{applicationId}/references",
        tag: "Verification",
        summary: "Add a client reference (references are staff-owned, N-PROF-01 Q6)",
        access: need("vet"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on version: a replayed add either replays its own result or finds a version it did not present.",
        },
        audit: { kind: "events", events: ["verification.check_changed"] },
        body: addVerificationReferenceSchema,
        success: {
            status: 200,
            description: "The application with the new reference",
            data: verificationApplicationSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "patch",
        path: "/verification/applications/{applicationId}/references/{index}",
        tag: "Verification",
        summary: "Record what a reference call concluded (verified or unreachable)",
        access: need("vet"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on version: recording the same call twice cannot double-count it towards the references check.",
        },
        audit: { kind: "events", events: ["verification.check_changed"] },
        body: setReferenceStatusSchema,
        success: {
            status: 200,
            description: "The application with the updated reference",
            data: verificationApplicationSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/verification/applications/{applicationId}/documents/{mediaId}/review",
        tag: "Verification",
        summary: "Accept or reject one attached document (a reason is required to reject)",
        access: need("vet"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on version: a retried review either replays its verdict or finds a version it did not present.",
        },
        audit: { kind: "events", events: ["verification.check_changed"] },
        body: reviewVerificationDocumentSchema,
        success: {
            status: 200,
            description: "The application with the document's verdict",
            data: verificationApplicationSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/reviews/summary",
        tag: "Review queue",
        summary: "Open queue tab counters, including the caller's own assigned count",
        access: need("review"),
        success: {
            status: 200,
            description: "Counts for open, mine, medium, custom and scope",
            data: reviewSummaryCountsSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/reviews/options",
        tag: "Review queue",
        summary: "Assignable staff and scope-editor options",
        access: need("review"),
        success: {
            status: 200,
            description:
                "Active staff who hold the review permission; the Feature Library is empty until M9 and reports featuresAvailable=false",
            data: reviewOptionsSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/briefs/{briefId}/documents",
        tag: "Review queue",
        summary:
            "Render the brief's Scope Pack or issued estimate as a PDF (N-PDF-01); the requirements document belongs to a project",
        access: need("review"),
        query: documentQuerySchema,
        success: {
            status: 200,
            description: "The PDF as base64",
            data: documentFileSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/reviews/{reviewId}",
        tag: "Review queue",
        summary: "One review with its scope, questions and server-owned estimate",
        access: need("review"),
        success: {
            status: 200,
            description: "The review detail, including the current version for later mutations",
            data: reviewDetailSchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/reviews",
        tag: "Review queue",
        summary: "Create a review draft (staff-only; the only creator until M9)",
        access: need("review"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Server-generated unique reference (unique index, bounded retry) plus the idempotency key for the retry window.",
        },
        audit: { kind: "events", events: ["review.created"] },
        body: createReviewSchema,
        success: {
            status: 201,
            description: "Receipt for the new draft; the client then reads the detail by id",
            data: reviewActionReceiptSchema,
        },
        errors: [400, 401, 403, 409, 412, 503],
    },
    {
        method: "patch",
        path: "/reviews/{reviewId}",
        tag: "Review queue",
        summary: "Save draft scope, questions, note and owner (open reviews only)",
        access: need("review"),
        idempotency: repeatable(
            "Version-guarded compare-and-set: a repeat with the same version is rejected as a conflict and cannot duplicate an effect, so a key adds nothing.",
        ),
        audit: { kind: "events", events: ["review.scope.updated", "review.assigned"] },
        body: saveReviewSchema,
        success: {
            status: 200,
            description:
                "New status and version; the client sends the version back on the next edit",
            data: reviewActionReceiptSchema,
        },
        errors: [400, 401, 403, 404, 409, 412, 503],
    },
    {
        method: "post",
        path: "/reviews/{reviewId}/approve",
        tag: "Review queue",
        summary: "Approve a review and release the scope (admin permission; idempotent command)",
        access: need("approve"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on version plus the terminal status: only status=open at the presented version can transition to approved.",
        },
        audit: { kind: "events", events: ["review.approved"] },
        body: approveReviewSchema,
        success: {
            status: 200,
            description: "Receipt with the terminal status and the new version",
            data: reviewActionReceiptSchema,
        },
        errors: [400, 401, 403, 404, 409, 412, 503],
    },
    {
        method: "post",
        path: "/reviews/{reviewId}/return",
        tag: "Review queue",
        summary: "Return a review to the client with a required note (admin permission)",
        access: need("approve"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on version plus the terminal status: only status=open at the presented version can transition to returned.",
        },
        audit: { kind: "events", events: ["review.returned"] },
        body: returnReviewSchema,
        success: {
            status: 200,
            description: "Receipt with the terminal status and the new version",
            data: reviewActionReceiptSchema,
        },
        errors: [400, 401, 403, 404, 409, 412, 503],
    },
    {
        method: "get",
        path: "/library",
        tag: "Feature Library",
        summary: "The draft library, what is published, and whether the two differ",
        access: need("library"),
        success: {
            status: 200,
            description: "Draft features, the published version (or none) and its categories",
            data: librarySnapshotSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/library/versions",
        tag: "Feature Library",
        summary: "Published library versions, newest first",
        access: need("library"),
        query: libraryVersionsQuerySchema,
        success: {
            status: 200,
            description: "Version entries with their checksums",
            data: z.object({
                items: z.array(libraryVersionEntrySchema),
                meta: z.object({ limit: z.number().int(), hasNext: z.boolean() }),
            }),
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "get",
        path: "/library/versions/{version}",
        tag: "Feature Library",
        summary: "One published version, exactly as it was frozen",
        access: need("library"),
        success: {
            status: 200,
            description: "The immutable snapshot of that version",
            data: libraryVersionDetailSchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/library/features",
        tag: "Feature Library",
        summary: "Add a feature to the draft (the key is unique and stable)",
        access: need("library"),
        idempotency: {
            kind: "required",
            domainGuard:
                "The feature key is unique, so a replay of the same key finds the row it created instead of a duplicate.",
        },
        audit: { kind: "events", events: ["library.feature_created"] },
        body: createLibraryFeatureSchema,
        success: {
            status: 200,
            description: "The draft feature with its version",
            data: libraryFeatureSchema,
        },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "patch",
        path: "/library/features/{key}",
        tag: "Feature Library",
        summary: "Edit one draft feature (compare-and-set on its version)",
        access: need("library"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on the feature's version: a stale edit is a 409 instead of a silent overwrite.",
        },
        audit: { kind: "events", events: ["library.feature_updated"] },
        body: updateLibraryFeatureSchema,
        success: {
            status: 200,
            description: "The updated draft feature",
            data: libraryFeatureSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "delete",
        path: "/library/features/{key}",
        tag: "Feature Library",
        summary: "Remove a feature from the draft (published versions are untouched)",
        access: need("library"),
        idempotency: repeatable(
            "Deleting an absent key is a 404, so a replay cannot remove a feature added afterwards with the same key.",
        ),
        audit: { kind: "events", events: ["library.feature_removed"] },
        body: removeLibraryFeatureSchema,
        success: {
            status: 200,
            description: "The removed key",
            data: z.object({ key: z.string() }),
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/library/publish",
        tag: "Feature Library",
        summary: "Publish the draft as the next immutable library version (idempotent command)",
        access: need("library"),
        idempotency: {
            kind: "required",
            domainGuard:
                "The version number is claimed by a unique index, so a replay returns the version it created and a simultaneous publish gets a conflict.",
        },
        audit: { kind: "events", events: ["library.published"] },
        body: publishLibrarySchema,
        success: {
            status: 200,
            description: "The new version entry with its checksum",
            data: libraryVersionEntrySchema,
        },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "get",
        path: "/agencies/{agencyId}/rates",
        tag: "Rate card",
        summary: "An agency's own rate card, for staff who vet it (never public)",
        access: need("vet"),
        success: {
            status: 200,
            description: "The agency's current version and recent history",
            data: agencyRateCardSchema,
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "get",
        path: "/rates",
        tag: "Rate card",
        summary: "The draft platform rate card, the published card and whether they differ",
        access: need("library"),
        success: {
            status: 200,
            description:
                "Draft rates in minor units, the published card (or none), and role labels",
            data: rateCardSnapshotSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/rates/versions",
        tag: "Rate card",
        summary: "Published rate cards, newest first",
        access: need("library"),
        query: rateCardVersionsQuerySchema,
        success: {
            status: 200,
            description: "Card versions with their checksums",
            data: z.object({
                items: z.array(rateCardVersionEntrySchema),
                meta: z.object({ limit: z.number().int(), hasNext: z.boolean() }),
            }),
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "get",
        path: "/rates/versions/{version}",
        tag: "Rate card",
        summary: "One published rate card, exactly as it was frozen",
        access: need("library"),
        success: {
            status: 200,
            description: "The immutable card",
            data: rateCardVersionEntrySchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "patch",
        path: "/rates",
        tag: "Rate card",
        summary: "Save the draft card (version 0 creates it; otherwise compare-and-set)",
        access: need("library"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on the draft version (0 = create): a replay finds the version it wrote or a conflict, never a silent overwrite.",
        },
        audit: { kind: "events", events: ["rate_card.updated"] },
        body: saveRateCardSchema,
        success: {
            status: 200,
            description: "The saved draft with its new version",
            data: rateCardSnapshotSchema.shape.draft,
        },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "post",
        path: "/rates/publish",
        tag: "Rate card",
        summary: "Publish the draft as the next immutable rate card (idempotent command)",
        access: need("library"),
        idempotency: {
            kind: "required",
            domainGuard:
                "The version number is claimed by a unique index, so a replay returns the card it created and a simultaneous publish gets a conflict.",
        },
        audit: { kind: "events", events: ["rate_card.published"] },
        body: publishRateCardSchema,
        success: {
            status: 200,
            description: "The new card version with its checksum",
            data: rateCardVersionEntrySchema,
        },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "get",
        path: "/estimation/rules",
        tag: "Estimation rules",
        summary: "The ten estimation rules: the draft, the published version and the history",
        access: need("library"),
        success: {
            status: 200,
            description:
                "Draft, published version (version 1 is the built-in launch values), history, limits",
            data: estimateRulesSnapshotSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "patch",
        path: "/estimation/rules",
        tag: "Estimation rules",
        summary:
            "Save changed rules as the draft (version 0 creates it; otherwise compare-and-set)",
        access: need("settings"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on the draft version (0 = create): a replay finds the version it wrote or a conflict.",
        },
        audit: { kind: "events", events: ["estimate_rules.draft_saved"] },
        body: saveEstimateRulesSchema,
        success: {
            status: 200,
            description: "The saved draft with its new version",
            data: estimateRulesSnapshotSchema.shape.draft,
        },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "post",
        path: "/estimation/rules/publish",
        tag: "Estimation rules",
        summary:
            "Publish the draft as the next immutable rules version (a different admin from the one who saved it)",
        access: need("settings"),
        idempotency: {
            kind: "required",
            domainGuard:
                "The version number is claimed by a unique index, so a replay returns the version it created and a simultaneous publish gets a conflict.",
        },
        audit: { kind: "events", events: ["estimate_rules.published"] },
        body: publishEstimateRulesSchema,
        success: {
            status: 200,
            description: "The new rules version with its checksum",
            data: estimateRulesVersionSchema,
        },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "get",
        path: "/ai",
        tag: "AI cost & quality",
        summary:
            "AI governance snapshot: live and pending configuration, budget, runs, usage, golden set",
        access: need("library"),
        success: {
            status: 200,
            description:
                "The live and pending configuration, the token budget, recorded runs, 14-day usage and golden-set counts",
            data: aiSnapshotSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/ai/golden-cases",
        tag: "AI cost & quality",
        summary: "Active golden-set cases (title, language, feature count, last result)",
        access: need("library"),
        query: goldenCasesQuerySchema,
        success: {
            status: 200,
            description: "Cases in number order; briefs are never returned in the list",
            data: goldenCasesPageSchema,
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "patch",
        path: "/ai/settings",
        tag: "AI cost & quality",
        summary: "Set the daily token budget and per-call cap (0 budget switches AI off)",
        access: need("library"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on the settings version (0 = first save): a replay finds the version it wrote or a conflict.",
        },
        audit: { kind: "events", events: ["ai.settings_updated"] },
        body: saveAiSettingsSchema,
        success: {
            status: 200,
            description: "The snapshot with the new limits",
            data: aiSnapshotSchema,
        },
        errors: [400, 401, 403, 409, 412, 503],
    },
    {
        method: "post",
        path: "/ai/proposals",
        tag: "AI cost & quality",
        summary: "Propose a prompt/model configuration (a new immutable version, pending)",
        access: need("library"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on the AI state version; the config version is claimed by a unique index.",
        },
        audit: { kind: "events", events: ["ai.config_proposed"] },
        body: proposeAiSchema,
        success: {
            status: 200,
            description: "The snapshot with the pending change",
            data: aiSnapshotSchema,
        },
        errors: [400, 401, 403, 409, 412, 503],
    },
    {
        method: "post",
        path: "/ai/proposals/discard",
        tag: "AI cost & quality",
        summary: "Discard the pending proposal (its version stays in history, never live)",
        access: need("library"),
        idempotency: {
            kind: "required",
            domainGuard: "Compare-and-set on the AI state version.",
        },
        audit: { kind: "events", events: ["ai.proposal_discarded"] },
        body: aiStateVersionSchema,
        success: {
            status: 200,
            description: "The snapshot without a pending change",
            data: aiSnapshotSchema,
        },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "post",
        path: "/ai/proposals/evaluate",
        tag: "AI cost & quality",
        summary: "Run the golden set on the pending proposal and record the score",
        access: need("library"),
        idempotency: repeatable(
            "Calls a provider, so it cannot be a database transaction; a repeat records a new immutable run and changes nothing else.",
        ),
        audit: { kind: "events", events: ["ai.evaluation_recorded"] },
        success: {
            status: 200,
            description: "The snapshot including the recorded run",
            data: aiSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/ai/live/evaluate",
        tag: "AI cost & quality",
        summary: "Run the golden set on the live configuration and record the score",
        access: need("library"),
        idempotency: repeatable(
            "Calls a provider, so it cannot be a database transaction; a repeat records a new immutable run and changes nothing else.",
        ),
        audit: { kind: "events", events: ["ai.evaluation_recorded"] },
        success: {
            status: 200,
            description: "The snapshot including the recorded run",
            data: aiSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/ai/proposals/make-live",
        tag: "AI cost & quality",
        summary: "Make the pending proposal live (needs a passing run on the current golden set)",
        access: need("library"),
        idempotency: {
            kind: "required",
            domainGuard:
                "Compare-and-set on the AI state version: a replay returns the stored answer, a second admin gets a conflict.",
        },
        audit: { kind: "events", events: ["ai.config_live"] },
        body: aiStateVersionSchema,
        success: {
            status: 200,
            description: "The snapshot with the new live configuration",
            data: aiSnapshotSchema,
        },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "post",
        path: "/ai/golden-cases",
        tag: "AI cost & quality",
        summary: "Add a golden-set case (staff-written brief, never customer data)",
        access: need("library"),
        idempotency: {
            kind: "required",
            domainGuard:
                "The case number is claimed by a unique index, so a replay returns the stored answer.",
        },
        audit: { kind: "events", events: ["ai.golden_case_added"] },
        body: createGoldenCaseSchema,
        success: {
            status: 200,
            description: "The first page of active cases",
            data: goldenCasesPageSchema,
        },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "delete",
        path: "/ai/golden-cases/{caseId}",
        tag: "AI cost & quality",
        summary: "Archive a golden-set case (it stays in history)",
        access: need("library"),
        idempotency: {
            kind: "required",
            domainGuard: "Archiving an archived case is a no-op, so a repeat is the same outcome.",
        },
        audit: { kind: "events", events: ["ai.golden_case_archived"] },
        success: {
            status: 200,
            description: "The archived id",
            data: z.object({ id: z.string(), archived: z.literal(true) }),
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "get",
        path: "/marketplace/moderation",
        tag: "Marketplace moderation",
        summary: "Flags, projects, bids and NDA acceptances for moderation",
        access: need("moderate"),
        success: {
            status: 200,
            description: "The moderation snapshot",
            data: moderationSnapshotSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/marketplace/flags/{id}/thread",
        tag: "Marketplace moderation",
        summary:
            "Read the conversation a moderation flag points at (only for that flag's project and agency; every read is audited)",
        access: need("moderate"),
        success: {
            status: 200,
            description: "The flagged conversation",
            data: flagThreadSchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/marketplace/flags/{id}/resolve",
        tag: "Marketplace moderation",
        summary: "Resolve a flag: dismiss, warn or suspend",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "A flag resolves once." },
        audit: { kind: "events", events: ["marketplace.flag_resolved"] },
        body: resolveFlagSchema,
        success: {
            status: 200,
            description: "The moderation snapshot",
            data: moderationSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/marketplace/projects/{id}/hold",
        tag: "Marketplace moderation",
        summary: "Put a published project on hold (reversible)",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "Only a published project is held." },
        audit: { kind: "events", events: ["marketplace.project_held"] },
        body: projectReasonSchema,
        success: {
            status: 200,
            description: "The moderation snapshot",
            data: moderationSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/marketplace/projects/{id}/release",
        tag: "Marketplace moderation",
        summary: "Release a held project",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "Only a held project is released." },
        audit: { kind: "events", events: ["marketplace.project_released"] },
        body: emptyBodySchema,
        success: {
            status: 200,
            description: "The moderation snapshot",
            data: moderationSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/marketplace/projects/{id}/remove",
        tag: "Marketplace moderation",
        summary: "Remove a project (final)",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "Removal is final." },
        audit: { kind: "events", events: ["marketplace.project_removed"] },
        body: projectReasonSchema,
        success: {
            status: 200,
            description: "The moderation snapshot",
            data: moderationSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/marketplace/bids/{id}/hide",
        tag: "Marketplace moderation",
        summary: "Hide a bid with a fixed reason (reversible)",
        access: need("moderate"),
        idempotency: {
            kind: "required",
            domainGuard: "Only a submitted or shortlisted bid is hidden.",
        },
        audit: { kind: "events", events: ["marketplace.bid_hidden"] },
        body: hideBidSchema,
        success: {
            status: 200,
            description: "The moderation snapshot",
            data: moderationSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/marketplace/bids/{id}/restore",
        tag: "Marketplace moderation",
        summary: "Restore a hidden bid",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "Only a hidden bid is restored." },
        audit: { kind: "events", events: ["marketplace.bid_restored"] },
        body: emptyBodySchema,
        success: {
            status: 200,
            description: "The moderation snapshot",
            data: moderationSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/marketplace/bids/{id}/remove",
        tag: "Marketplace moderation",
        summary: "Remove a hidden bid (final)",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "Removal is final." },
        audit: { kind: "events", events: ["marketplace.bid_removed"] },
        body: emptyBodySchema,
        success: {
            status: 200,
            description: "The moderation snapshot",
            data: moderationSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/sponsorship",
        tag: "Sponsorship",
        summary: "Sponsorship campaigns",
        access: need("sponsor"),
        success: { status: 200, description: "The campaigns", data: sponsorshipSnapshotSchema },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/sponsorship/campaigns/{id}/approve",
        tag: "Sponsorship",
        summary: "Approve a pending campaign",
        access: need("sponsor"),
        idempotency: { kind: "required", domainGuard: "Only a pending campaign is approved." },
        audit: { kind: "events", events: ["sponsorship.approved"] },
        body: emptyBodySchema,
        success: { status: 200, description: "The campaigns", data: sponsorshipSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/sponsorship/campaigns/{id}/reject",
        tag: "Sponsorship",
        summary: "Reject a pending campaign (final)",
        access: need("sponsor"),
        idempotency: { kind: "required", domainGuard: "Only a pending campaign is rejected." },
        audit: { kind: "events", events: ["sponsorship.rejected"] },
        body: campaignReasonSchema,
        success: { status: 200, description: "The campaigns", data: sponsorshipSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/sponsorship/campaigns/{id}/stop",
        tag: "Sponsorship",
        summary: "Stop an active campaign (final)",
        access: need("sponsor"),
        idempotency: { kind: "required", domainGuard: "Only an active campaign is stopped." },
        audit: { kind: "events", events: ["sponsorship.stopped"] },
        body: campaignReasonSchema,
        success: { status: 200, description: "The campaigns", data: sponsorshipSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/change-requests",
        tag: "Change requests",
        summary: "Change requests with staff notes, newest first",
        access: need("moderate"),
        query: staffCursorQuerySchema,
        success: {
            status: 200,
            description: "The change requests",
            data: changeRequestsSnapshotSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/change-requests/{id}/notes",
        tag: "Change requests",
        summary: "Add an internal note",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "Notes append." },
        audit: { kind: "events", events: ["delivery.change_note_added"] },
        body: changeRequestNoteSchema,
        success: {
            status: 200,
            description: "The change requests",
            data: changeRequestsSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/change-requests/{id}/nudge",
        tag: "Change requests",
        summary: "Nudge the waiting party (once per 24 hours)",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "One nudge per day." },
        audit: { kind: "events", events: ["delivery.change_nudged"] },
        body: emptyBodySchema,
        success: {
            status: 200,
            description: "The change requests",
            data: changeRequestsSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/disputes",
        tag: "Disputes",
        summary: "Disputes, newest first",
        access: need("moderate"),
        query: staffCursorQuerySchema,
        success: { status: 200, description: "The disputes", data: disputesSnapshotSchema },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/disputes/{id}/ask",
        tag: "Disputes",
        summary: "Ask one party a question",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "One question at a time." },
        audit: { kind: "events", events: ["dispute.asked"] },
        body: askSchema,
        success: { status: 200, description: "The disputes", data: disputesSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/disputes/{id}/decide",
        tag: "Disputes",
        summary: "Decide release, refund or split (moves no money)",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "Decided once." },
        audit: { kind: "events", events: ["dispute.decided"] },
        body: decideSchema,
        success: { status: 200, description: "The disputes", data: disputesSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/marketplace/reviews/{id}/publish",
        tag: "Marketplace moderation",
        summary: "Publish a pending review",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "Only pending." },
        audit: { kind: "events", events: ["marketplace.review_published"] },
        body: emptyBodySchema,
        success: {
            status: 200,
            description: "The moderation snapshot",
            data: moderationSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/marketplace/reviews/{id}/hide",
        tag: "Marketplace moderation",
        summary: "Hide a review with a reason (reversible)",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "Only pending or published." },
        audit: { kind: "events", events: ["marketplace.review_hidden"] },
        body: reviewHideSchema,
        success: {
            status: 200,
            description: "The moderation snapshot",
            data: moderationSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/marketplace/reviews/{id}/restore",
        tag: "Marketplace moderation",
        summary: "Restore a hidden review",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "Only hidden." },
        audit: { kind: "events", events: ["marketplace.review_restored"] },
        body: emptyBodySchema,
        success: {
            status: 200,
            description: "The moderation snapshot",
            data: moderationSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/marketplace/reviews/{id}/remove",
        tag: "Marketplace moderation",
        summary: "Remove a hidden review (final)",
        access: need("moderate"),
        idempotency: { kind: "required", domainGuard: "Final." },
        audit: { kind: "events", events: ["marketplace.review_removed"] },
        body: emptyBodySchema,
        success: {
            status: 200,
            description: "The moderation snapshot",
            data: moderationSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/funds",
        tag: "Funds",
        summary: "Funds, payouts, refunds, balances and reconciliation",
        access: need("revenue"),
        query: fundsQuerySchema,
        success: { status: 200, description: "The funds snapshot", data: fundsSnapshotSchema },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/revenue",
        tag: "Revenue",
        summary: "Revenue by stream, ledger lines and non-revenue balances (ledger only)",
        access: need("revenue"),
        success: { status: 200, description: "The revenue snapshot", data: revenueSnapshotSchema },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/payments",
        tag: "Payments",
        summary: "Payments (no payment partner is configured)",
        access: need("revenue"),
        success: {
            status: 200,
            description: "The payments snapshot",
            data: paymentsSnapshotSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/money/settings",
        tag: "Payments",
        summary: "Money settings (minimum withdrawal)",
        access: need("revenue"),
        success: { status: 200, description: "Money settings", data: moneySettingsViewSchema },
        errors: [401, 403, 503],
    },
    {
        method: "patch",
        path: "/money/settings",
        tag: "Payments",
        summary: "Save the money settings (minimum withdrawal)",
        access: need("payouts"),
        idempotency: {
            kind: "required",
            domainGuard: "Guarded by the settings version; a stale version is a 409.",
        },
        audit: { kind: "events", events: ["money.settings_saved"] },
        body: saveMoneySettingsSchema,
        success: { status: 200, description: "Money settings", data: moneySettingsViewSchema },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "get",
        path: "/fees",
        tag: "Fees",
        summary: "Versioned fee schedule",
        access: need("fees"),
        success: { status: 200, description: "The fee schedule", data: feesSnapshotSchema },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/fees/schedule",
        tag: "Fees",
        summary: "Schedule a new fee version",
        access: need("fees"),
        idempotency: {
            kind: "required",
            domainGuard: "A version number is allocated in the transaction.",
        },
        audit: { kind: "events", events: ["fees.version_scheduled"] },
        body: scheduleFeeSchema,
        success: { status: 200, description: "The fee schedule", data: feesSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/{id}/remind",
        tag: "Funds",
        summary: "Remind the client to review a submitted milestone",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "One reminder a day." },
        audit: { kind: "events", events: ["money.fund_reminded"] },
        body: emptyBodySchema,
        success: { status: 200, description: "The funds snapshot", data: fundsSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/release-run",
        tag: "Funds",
        summary: "Settle funds past the 14-day window now",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "Each fund settles once." },
        audit: { kind: "events", events: ["money.release_run"] },
        body: emptyBodySchema,
        success: { status: 200, description: "The funds snapshot", data: fundsSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/sweep",
        tag: "Funds",
        summary: "Sweep unswept fees into revenue",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "The balance moves once." },
        audit: { kind: "events", events: ["money.fees_swept"] },
        body: emptyBodySchema,
        success: { status: 200, description: "The funds snapshot", data: fundsSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/funds/refunds",
        tag: "Funds",
        summary:
            "Every refund, newest first (dispute refunds, client requests and simulated executions)",
        access: need("revenue"),
        success: {
            status: 200,
            description: "The refund list",
            data: refundListSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/funds/refunds/{id}/approve",
        tag: "Funds",
        summary: "Approve a client refund request; the held fund settles in the same transaction",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "A request is approved once." },
        audit: { kind: "events", events: ["money.refund_approved"] },
        body: emptyBodySchema,
        success: { status: 200, description: "The approved refund", data: refundViewSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/refunds/{id}/reject",
        tag: "Funds",
        summary: "Reject a client refund request with a reason",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "Only a requested refund is rejected." },
        audit: { kind: "events", events: ["money.refund_rejected"] },
        body: payoutNoteSchema,
        success: { status: 200, description: "The rejected refund", data: refundViewSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/refunds/{id}/confirm",
        tag: "Funds",
        summary:
            "Execute a refund (DEMO_SIMULATED: no provider in this system can refund; nothing here says real money moved)",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "Executed once." },
        audit: { kind: "events", events: ["money.refund_simulated"] },
        body: emptyBodySchema,
        success: { status: 200, description: "The executed refund", data: refundViewSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/refunds/{id}/fail",
        tag: "Funds",
        summary: "Mark a refund failed; the money returns to the client's held balance",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "Only a refund in progress can fail." },
        audit: { kind: "events", events: ["money.refund_failed"] },
        body: payoutNoteSchema,
        success: { status: 200, description: "The failed refund", data: refundViewSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/payouts/{id}/send",
        tag: "Funds",
        summary: "Approve a payout (all four checks must pass)",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "A payout leaves review once." },
        audit: { kind: "events", events: ["money.payout_sent"] },
        body: emptyBodySchema,
        success: { status: 200, description: "The funds snapshot", data: fundsSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/payouts/{id}/reject",
        tag: "Funds",
        summary: "Reject a payout with a reason",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "Only in review." },
        audit: { kind: "events", events: ["money.payout_rejected"] },
        body: payoutNoteSchema,
        success: { status: 200, description: "The funds snapshot", data: fundsSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/payouts/{id}/ask",
        tag: "Funds",
        summary: "Ask the agency for more information",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "Harmless to repeat." },
        audit: { kind: "events", events: ["money.payout_asked"] },
        body: emptyBodySchema,
        success: { status: 200, description: "The funds snapshot", data: fundsSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/payouts/{id}/paid",
        tag: "Funds",
        summary:
            "Execute a sent payout through the payout port (DEMO_SIMULATED: never an actual bank transfer)",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "Executed once." },
        audit: { kind: "events", events: ["money.payout_simulated"] },
        body: emptyBodySchema,
        success: { status: 200, description: "The funds snapshot", data: fundsSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/payouts/{id}/fail",
        tag: "Funds",
        summary: "Record a failed transfer; the money is owed to the agency again",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "Only a sent payout can fail." },
        audit: { kind: "events", events: ["money.payout_failed"] },
        body: payoutNoteSchema,
        success: { status: 200, description: "The funds snapshot", data: fundsSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/payouts/{id}/retry",
        tag: "Funds",
        summary: "Return a failed payout to review for another attempt",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "Only a failed payout returns to review." },
        audit: { kind: "events", events: ["money.payout_retried"] },
        body: emptyBodySchema,
        success: { status: 200, description: "The funds snapshot", data: fundsSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/settlements",
        tag: "Funds",
        summary:
            "Settlement records: what each agency was owed for a period (simulated reconciliation reference)",
        access: need("revenue"),
        success: {
            status: 200,
            description: "Settlement records, newest period first",
            data: settlementListSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/settlements",
        tag: "Funds",
        summary: "Calculate and record one agency settlement for a period",
        access: need("payouts"),
        idempotency: {
            kind: "required",
            domainGuard: "One record per agency per period; a replay returns the stored record.",
        },
        audit: { kind: "events", events: ["money.settlement_recorded"] },
        body: settlementCreateSchema,
        success: { status: 200, description: "The settlement", data: settlementViewSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/settlements/{id}/confirm",
        tag: "Funds",
        summary: "Confirm a draft settlement",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "A draft is confirmed once." },
        audit: { kind: "events", events: ["money.settlement_confirmed"] },
        body: emptyBodySchema,
        success: { status: 200, description: "The settlement", data: settlementViewSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/settlements/{id}/void",
        tag: "Funds",
        summary: "Void a draft settlement with a reason",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "Only a draft is voided." },
        audit: { kind: "events", events: ["money.settlement_void"] },
        body: payoutNoteSchema,
        success: { status: 200, description: "The settlement", data: settlementViewSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/statements",
        tag: "Funds",
        summary: "Provider statement imports and the rows still waiting for review",
        access: need("revenue"),
        success: {
            status: 200,
            description: "Imports, open review counts and the row states",
            data: statementImportListSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/statements/import",
        tag: "Funds",
        summary:
            "Import one provider statement CSV (provider-neutral contract; synthetic Sandbox fixtures in development)",
        access: need("payouts"),
        idempotency: {
            kind: "required",
            domainGuard:
                "A re-import is safe: the same rows become duplicates and are never matched twice.",
        },
        audit: { kind: "events", events: ["money.statement_imported"] },
        body: statementImportSchema,
        success: {
            status: 200,
            description: "The stored import and its rows",
            data: statementImportDetailSchema,
        },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "get",
        path: "/statements/{id}",
        tag: "Funds",
        summary: "One statement import with its rows, optionally only those in one match state",
        access: need("revenue"),
        query: statementRowsQuerySchema,
        success: {
            status: 200,
            description: "The import and its rows",
            data: statementImportDetailSchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/statements/{id}/rows/{rowId}/review",
        tag: "Funds",
        summary: "Record Finance's review note on an unmatched or mismatched statement row",
        access: need("payouts"),
        idempotency: { kind: "required", domainGuard: "A row is reviewed once." },
        audit: { kind: "events", events: ["money.statement_row_reviewed"] },
        body: payoutNoteSchema,
        success: { status: 200, description: "The reviewed row", data: statementRowSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/reconciliation/statement",
        tag: "Funds",
        summary: "Record the partner statement balance",
        access: need("revenue"),
        idempotency: { kind: "required", domainGuard: "A statement is an append." },
        audit: { kind: "events", events: ["money.statement_recorded"] },
        body: statementSchema,
        success: { status: 200, description: "The funds snapshot", data: fundsSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/funds/reconciliation/{id}/resolve",
        tag: "Funds",
        summary: "Resolve a reconciliation discrepancy with a note",
        access: need("revenue"),
        idempotency: { kind: "required", domainGuard: "Resolved once." },
        audit: { kind: "events", events: ["money.discrepancy_resolved"] },
        body: resolveSchema,
        success: { status: 200, description: "The funds snapshot", data: fundsSnapshotSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/crm",
        tag: "CRM",
        summary: "Board and list of leads, staff and rules (no message bodies)",
        access: need("crm"),
        success: { status: 200, description: "The CRM snapshot", data: crmSnapshotSchema },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/crm/leads/{id}",
        tag: "CRM",
        summary: "One lead with its message log (the drawer)",
        access: need("crm"),
        success: { status: 200, description: "The lead", data: leadDetailSchema },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/crm/leads",
        tag: "CRM",
        summary: "Add a lead (one open lead per kind and email)",
        access: need("crm"),
        idempotency: {
            kind: "required",
            domainGuard: "One open lead per (kind, email) by a partial unique index.",
        },
        audit: { kind: "events", events: ["crm.lead_created", "crm.lead_matched"] },
        body: createLeadSchema,
        success: {
            status: 200,
            description: "The lead id and whether it was new",
            data: z.object({ leadId: z.string(), created: z.boolean() }),
        },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "patch",
        path: "/crm/leads/{id}/stage",
        tag: "CRM",
        summary: "Move a lead to a stage of its own kind",
        access: need("crm"),
        idempotency: { kind: "required", domainGuard: "Setting a stage is absolute." },
        audit: { kind: "events", events: ["crm.stage_changed"] },
        body: stageSchema,
        success: {
            status: 200,
            description: "The lead with its drawer detail",
            data: leadDetailSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "patch",
        path: "/crm/leads/{id}/owner",
        tag: "CRM",
        summary: "Assign or clear the owner",
        access: need("crm"),
        idempotency: { kind: "required", domainGuard: "Setting an owner is absolute." },
        audit: { kind: "events", events: ["crm.owner_changed"] },
        body: ownerSchema,
        success: {
            status: 200,
            description: "The lead with its drawer detail",
            data: leadDetailSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/crm/leads/{id}/messages",
        tag: "CRM",
        summary: "Log an Email or WhatsApp message (nothing is sent)",
        access: need("crm"),
        idempotency: { kind: "required", domainGuard: "The stored response replays." },
        audit: { kind: "events", events: ["crm.message_logged"] },
        body: messageSchema,
        success: {
            status: 200,
            description: "The lead with its drawer detail",
            data: leadDetailSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/crm/leads/{id}/reminders",
        tag: "CRM",
        summary: "Log a reminder (nothing is sent)",
        access: need("crm"),
        idempotency: { kind: "required", domainGuard: "The stored response replays." },
        audit: { kind: "events", events: ["crm.reminder_logged"] },
        body: reminderSchema,
        success: {
            status: 200,
            description: "The lead with its drawer detail",
            data: leadDetailSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/crm/leads/{id}/tasks",
        tag: "CRM",
        summary: "Add a task due in 4, 24 or 72 hours",
        access: need("crm"),
        idempotency: { kind: "required", domainGuard: "The stored response replays." },
        audit: { kind: "events", events: ["crm.task_added"] },
        body: taskSchema,
        success: {
            status: 200,
            description: "The lead with its drawer detail",
            data: leadDetailSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "patch",
        path: "/crm/leads/{id}/tasks/{taskId}",
        tag: "CRM",
        summary: "Mark a task done or not done",
        access: need("crm"),
        idempotency: { kind: "required", domainGuard: "Setting done is absolute." },
        audit: { kind: "events", events: ["crm.task_done_changed"] },
        body: taskDoneSchema,
        success: {
            status: 200,
            description: "The lead with its drawer detail",
            data: leadDetailSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "patch",
        path: "/crm/leads/{id}/note",
        tag: "CRM",
        summary: "Replace the lead note",
        access: need("crm"),
        idempotency: { kind: "required", domainGuard: "Saving a note replaces it." },
        audit: { kind: "events", events: ["crm.note_saved"] },
        body: noteSchema,
        success: {
            status: 200,
            description: "The lead with its drawer detail",
            data: leadDetailSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/crm/leads/{id}/outcome",
        tag: "CRM",
        summary: "Mark won, lost (reason required) or reopen",
        access: need("crm"),
        idempotency: {
            kind: "required",
            domainGuard: "An outcome from the wrong state is refused.",
        },
        audit: { kind: "events", events: ["crm.outcome_set"] },
        body: outcomeSchema,
        success: {
            status: 200,
            description: "The lead with its drawer detail",
            data: leadDetailSchema,
        },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/crm/leads/{id}/estimate-refresh",
        tag: "CRM",
        summary: "Re-run the estimate over the lead's linked brief",
        access: need("crm"),
        idempotency: {
            kind: "required",
            domainGuard: "The estimate service refuses a refresh when nothing changed.",
        },
        audit: { kind: "events", events: ["crm.estimate_refreshed"] },
        success: { status: 200, description: "The lead", data: leadDetailSchema },
        errors: [400, 401, 403, 404, 409, 412, 503],
    },
    {
        method: "get",
        path: "/consultations",
        tag: "Consultations",
        summary: "Consultations, analysts, bookable client leads and rules",
        access: need("crm"),
        success: {
            status: 200,
            description: "The consultations snapshot",
            data: consultationsSnapshotSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/consultations",
        tag: "Consultations",
        summary: "Book a consultation for a client lead",
        access: need("crm"),
        idempotency: { kind: "required", domainGuard: "The stored response replays." },
        audit: { kind: "events", events: ["consultation.booked"] },
        body: bookConsultationSchema,
        success: {
            status: 200,
            description: "The consultations snapshot",
            data: consultationsSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "patch",
        path: "/consultations/{id}/owner",
        tag: "Consultations",
        summary: "Reassign a scheduled consultation",
        access: need("crm"),
        idempotency: { kind: "required", domainGuard: "Setting the owner is absolute." },
        audit: { kind: "events", events: ["consultation.reassigned"] },
        body: reassignConsultationSchema,
        success: {
            status: 200,
            description: "The consultations snapshot",
            data: consultationsSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/consultations/{id}/outcome",
        tag: "Consultations",
        summary: "Log the outcome (assigned analyst or admin; anyone else gets 404)",
        access: { kind: "session" },
        idempotency: {
            kind: "required",
            domainGuard: "A completed consultation refuses a second outcome.",
        },
        audit: { kind: "events", events: ["consultation.outcome_logged"] },
        body: consultationOutcomeSchema,
        success: {
            status: 200,
            description: "The consultations snapshot",
            data: consultationsSnapshotSchema,
        },
        errors: [400, 401, 404, 503],
    },
    {
        method: "get",
        path: "/settings/consent",
        tag: "Platform settings",
        summary: "The consent wording shown on Quick Estimate capture (blank until legal sets it)",
        access: need("settings"),
        success: { status: 200, description: "The wording and its version", data: consentSchema },
        errors: [401, 403, 503],
    },
    {
        method: "patch",
        path: "/settings/consent",
        tag: "Platform settings",
        summary: "Save the consent wording in English and Bangla (compare-and-set on its version)",
        access: need("settings"),
        idempotency: {
            kind: "required",
            domainGuard: "Compare-and-set on the consent version (0 = first save).",
        },
        audit: { kind: "events", events: ["settings.consent_updated"] },
        body: saveConsentSchema,
        success: { status: 200, description: "The saved wording", data: consentSchema },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "post",
        path: "/library/map",
        tag: "Feature Library",
        summary:
            "Map free text onto the published library (names, aliases, categories; deterministic, nothing stored)",
        access: need("library"),
        idempotency: repeatable(
            "Read-only: it computes matches from the published library and stores nothing, so a repeat changes nothing.",
        ),
        audit: { kind: "events", events: ["library.mapped"] },
        body: mapBriefSchema,
        success: {
            status: 200,
            description:
                "Matches with the strength and the term they matched on, and the library version used",
            data: mapBriefResponseSchema,
        },
        errors: [400, 401, 403, 412, 503],
    },
    {
        method: "post",
        path: "/estimates/preview",
        tag: "Estimation",
        summary:
            "Compute hours, roles, weeks and the confidence gate from the published library (no price yet)",
        access: need("library"),
        idempotency: repeatable(
            "Computes and returns without writing anything, so repeating it returns the same numbers for the same input.",
        ),
        audit: { kind: "events", events: ["estimate.previewed"] },
        body: estimatePreviewSchema,
        success: {
            status: 200,
            description:
                "Hours, roles, drivers, weeks and the confidence gate; price is null with the blocking row named",
            data: estimatePreviewResponseSchema,
        },
        errors: [400, 401, 403, 412, 503],
    },
];
