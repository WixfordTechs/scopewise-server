import { z } from "zod";
import {
    currentEstimateSnapshotSchema,
    estimateSnapshotSummarySchema,
    estimateSnapshotViewSchema,
} from "@modules/estimate/estimate.schemas.js";
import {
    currentScopePackSchema,
    saveAnswersSchema,
    scopePackSummarySchema,
    scopePackViewSchema,
    scopeViewSchema,
} from "@modules/scope/scope.schemas.js";
import {
    briefListQuerySchema,
    briefSchema,
    createBriefSchema,
    submitBriefSchema,
    updateBriefSchema,
} from "@modules/brief/brief.schemas.js";
import { paginationMetaSchema } from "@shared/http/pagination.js";
import {
    user_languages,
    user_roles,
    week_starts,
} from "@modules/user-auth/constants/user-auth.constants.js";
import {
    notificationPreferencesSchema,
    updateNotificationPreferencesSchema,
} from "@modules/notifications/notifications.schemas.js";

const notificationFeedSchema = z
    .object({
        items: z.array(
            z
                .object({
                    id: z.string(),
                    kind: z.string(),
                    title: z.string(),
                    subtitle: z.string(),
                    href: z.string(),
                    read: z.boolean(),
                    createdAt: z.iso.datetime(),
                })
                .strict(),
        ),
        unreadCount: z.number().int(),
    })
    .strict();
import { captureLeadSchema, publicConsultationRequestSchema } from "@modules/crm/crm.schemas.js";
import { market_endpoints } from "@modules/marketplace/market.endpoints.js";
import { legalPublicSchema } from "@modules/settings/legal.service.js";
import { consentSchema } from "@modules/crm/services/consent.service.js";
import {
    agencyRateCardSchema,
    saveAgencyRateCardSchema,
} from "@modules/rates/rate-card.schemas.js";
import {
    agencyInvitationListSchema,
    agencyMemberListSchema,
    agencyMemberSchema,
    agencyProfileSchema,
    changeAgencyMemberRoleSchema,
    clientProfileSchema,
    createPortfolioItemSchema,
    inviteAgencyMemberSchema,
    portfolioItemSchema,
    portfolioListSchema,
    profileMediaViewSchema,
    updatePortfolioItemSchema,
    verificationSummarySchema,
    updateAgencyProfileSchema,
    updateClientProfileSchema,
} from "@modules/profile/profile.schemas.js";
import {
    applyForVerificationSchema,
    attachVerificationDocumentSchema,
    verificationApplicationSchema,
} from "@modules/verification/verification.schemas.js";
import {
    changePasswordSchema,
    deleteAccountSchema,
    exportDownloadSchema,
    forgotPasswordSchema,
    googleSignInSchema,
    loginSchema,
    resendCodeSchema,
    resetPasswordSchema,
    signUpSchema,
    updateProfileSchema,
    verifyEmailSchema,
} from "@modules/user-auth/validations/user-auth.validation.js";

/** Who may call an endpoint. Every customer auth endpoint also requires the BFF key. */
export type UserEndpointAccess = { readonly kind: "public" } | { readonly kind: "session" };

export interface UserEndpoint {
    /** The one customer role that may call this endpoint, when it is scoped to one (P10). */
    readonly role?: "client" | "agency";
    readonly method: "get" | "post" | "patch" | "delete";
    /** Relative to `/api/v1/auth`, OpenAPI style (`{param}`). */
    readonly path: string;
    readonly summary: string;
    readonly access: UserEndpointAccess;
    readonly body?: z.ZodType;
    readonly query?: z.ZodType;
    readonly success: {
        readonly status: 200 | 202 | 204;
        readonly data?: z.ZodType;
        readonly description: string;
    };
    readonly errors: readonly (400 | 401 | 403 | 404 | 409 | 412 | 429 | 503)[];
}

const iso = z.iso.datetime();
const role = z.enum(user_roles);

const signedIn = z.object({
    token: z.string(),
    sessionExpiresAt: iso,
    persistent: z.boolean(),
    user: z.object({ id: z.string(), email: z.string(), name: z.string(), roles: z.array(role) }),
});

const googleResult = z.union([
    signedIn.extend({ registrationRequired: z.literal(false) }),
    z.object({ registrationRequired: z.literal(true), email: z.string(), name: z.string() }),
]);

const sessionView = z.object({
    id: z.string(),
    current: z.boolean(),
    persistent: z.boolean(),
    userAgent: z.string().nullable(),
    createdAt: iso,
    lastSeenAt: iso,
    expiresAt: iso,
});

const profileView = z.object({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    phone: z.string().nullable(),
    roles: z.array(role),
    hasPassword: z.boolean(),
    hasGoogle: z.boolean(),
    createdAt: iso,
    deletionScheduledAt: iso.nullable(),
    preferences: z.object({
        language: z.enum(user_languages),
        outputLanguage: z.enum(user_languages),
        timezone: z.string(),
        weekStart: z.enum(week_starts),
        notifications: z.object({ productUpdates: z.boolean(), marketing: z.boolean() }),
    }),
});

const open: UserEndpointAccess = { kind: "public" };
const session: UserEndpointAccess = { kind: "session" };

const core_user_endpoints: readonly UserEndpoint[] = [
    {
        method: "post",
        path: "/signup",
        summary: "Create an account and email a verification code",
        access: open,
        body: signUpSchema,
        success: {
            status: 202,
            description: "Always the same answer, whether or not the email is already registered",
        },
        errors: [400, 401, 429, 503],
    },
    {
        method: "get",
        path: "/leads/consent",
        summary: "The consent wording shown on Quick Estimate capture (blank until legal sets it)",
        access: open,
        success: { status: 200, description: "The wording and its version", data: consentSchema },
        errors: [401, 503],
    },
    {
        method: "get",
        path: "/legal/{page}",
        summary: "The published version of a legal page (404 until an admin publishes it)",
        access: open,
        success: {
            status: 200,
            description: "The published text in English and Bangla",
            data: legalPublicSchema,
        },
        errors: [400, 404, 503],
    },
    {
        method: "post",
        path: "/leads/quick-estimate",
        summary:
            "Leave contact details for a Quick Estimate follow-up (same answer whether or not the email is known; refused until consent wording exists)",
        access: open,
        body: captureLeadSchema,
        success: { status: 202, description: "Always the same answer" },
        errors: [400, 401, 412, 429, 503],
    },
    {
        method: "post",
        path: "/leads/consultation-request",
        summary:
            "Ask for a consultation on a Quick Estimate lead (same answer whether or not the email is known)",
        access: open,
        body: publicConsultationRequestSchema,
        success: { status: 202, description: "Always the same answer" },
        errors: [400, 401, 429, 503],
    },
    {
        method: "post",
        path: "/verify-email",
        summary: "Verify the emailed code and sign in",
        access: open,
        body: verifyEmailSchema,
        success: { status: 200, description: "Email verified and signed in", data: signedIn },
        errors: [400, 401, 429, 503],
    },
    {
        method: "post",
        path: "/verify-email/resend",
        summary: "Send a new verification code",
        access: open,
        body: resendCodeSchema,
        success: { status: 202, description: "Same answer for every email" },
        errors: [400, 401, 429, 503],
    },
    {
        method: "post",
        path: "/login",
        summary: "Sign in with email and password",
        access: open,
        body: loginSchema,
        success: { status: 200, description: "Signed in", data: signedIn },
        errors: [400, 401, 403, 429, 503],
    },
    {
        method: "post",
        path: "/google",
        summary: "Sign in or register with a Google ID token",
        access: open,
        body: googleSignInSchema,
        success: {
            status: 200,
            description: "Signed in, or `registrationRequired` when a role and terms are needed",
            data: googleResult,
        },
        errors: [400, 401, 429, 503],
    },
    {
        method: "post",
        path: "/password/forgot",
        summary: "Email a password reset link",
        access: open,
        body: forgotPasswordSchema,
        success: { status: 202, description: "Same answer for every email" },
        errors: [400, 401, 429, 503],
    },
    {
        method: "post",
        path: "/password/reset",
        summary: "Set a new password with a reset link token",
        access: open,
        body: resetPasswordSchema,
        success: { status: 200, description: "Password updated; every device signed out" },
        errors: [400, 401, 429, 503],
    },
    {
        method: "post",
        path: "/password/change",
        summary: "Change your password",
        access: session,
        body: changePasswordSchema,
        success: { status: 200, description: "Password updated; other devices signed out" },
        errors: [400, 401, 403, 503],
    },
    {
        method: "get",
        path: "/sessions",
        summary: "Your active sessions",
        access: session,
        success: { status: 200, description: "Sessions", data: z.array(sessionView) },
        errors: [401, 503],
    },
    {
        method: "delete",
        path: "/sessions/{sessionId}",
        summary: "End one of your sessions",
        access: session,
        success: { status: 204, description: "Session ended" },
        errors: [400, 401, 404, 503],
    },
    {
        method: "get",
        path: "/me",
        summary: "Current customer and session expiry",
        access: session,
        success: {
            status: 200,
            description: "Current profile",
            data: z.object({
                id: z.string(),
                email: z.string(),
                name: z.string(),
                roles: z.array(role),
                persistent: z.boolean(),
                sessionExpiresAt: iso,
                idleExpiresAt: iso,
            }),
        },
        errors: [401, 503],
    },
    {
        method: "get",
        path: "/profile",
        summary: "Your profile and preferences",
        access: session,
        success: { status: 200, description: "Profile", data: profileView },
        errors: [401, 503],
    },
    {
        method: "patch",
        path: "/profile",
        summary: "Change your name, phone or preferences (only the fields you send)",
        access: session,
        body: updateProfileSchema,
        success: { status: 200, description: "Updated profile", data: profileView },
        errors: [400, 401, 503],
    },
    {
        method: "get",
        path: "/profile/client",
        summary: "Your marketplace client profile",
        access: session,
        success: { status: 200, description: "The profile", data: clientProfileSchema },
        errors: [401, 403, 404, 503],
    },
    {
        method: "patch",
        path: "/profile/client",
        summary:
            "Create or update your marketplace client profile (send a version once it exists; contact details are refused)",
        access: session,
        body: updateClientProfileSchema,
        success: { status: 200, description: "Saved profile", data: clientProfileSchema },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "get",
        path: "/profile/agency",
        summary: "Your agency marketplace profile",
        access: session,
        success: { status: 200, description: "The profile", data: agencyProfileSchema },
        errors: [401, 403, 404, 503],
    },
    {
        method: "patch",
        path: "/profile/agency",
        summary:
            "Create or update your agency profile (slug must be free; tier and verification are staff-owned)",
        access: session,
        body: updateAgencyProfileSchema,
        success: { status: 200, description: "Saved profile", data: agencyProfileSchema },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "get",
        path: "/notifications",
        summary: "Your in-app notifications, newest first, with the unread count",
        access: session,
        success: { status: 200, description: "The feed", data: notificationFeedSchema },
        errors: [401, 503],
    },
    {
        method: "post",
        path: "/notifications/read-all",
        summary: "Mark all of your notifications read",
        access: session,
        success: {
            status: 200,
            description: "How many moved",
            data: z.object({ updated: z.number().int(), unreadCount: z.literal(0) }).strict(),
        },
        errors: [401, 503],
    },
    {
        method: "get",
        path: "/notifications/preferences",
        summary:
            "Your in-app notification preferences (messages, bids and delivery updates; every category defaults to on)",
        access: session,
        success: {
            status: 200,
            description: "The preferences",
            data: notificationPreferencesSchema,
        },
        errors: [401, 503],
    },
    {
        method: "patch",
        path: "/notifications/preferences",
        summary:
            "Change your in-app notification preferences (payment, dispute, moderation and account notices are always on)",
        access: session,
        body: updateNotificationPreferencesSchema,
        success: {
            status: 200,
            description: "The saved preferences",
            data: notificationPreferencesSchema,
        },
        errors: [400, 401, 503],
    },
    {
        method: "patch",
        path: "/notifications/{id}/read",
        summary: "Mark one of your notifications read (repeating is harmless)",
        access: session,
        success: {
            status: 200,
            description: "The unread count after the change",
            data: z.object({ id: z.string(), unreadCount: z.number().int() }).strict(),
        },
        errors: [400, 401, 404, 503],
    },
    {
        method: "get",
        path: "/profile/agency/rates",
        summary:
            "Your agency's own rate card: the current version and recent history (agency and staff only)",
        access: session,
        success: { status: 200, description: "The card", data: agencyRateCardSchema },
        errors: [401, 403, 503],
    },
    {
        method: "patch",
        path: "/profile/agency/rates",
        summary:
            "Save your agency's rate card as the next immutable version (owner or manager; send the version you read, 0 for the first)",
        access: session,
        body: saveAgencyRateCardSchema,
        success: { status: 200, description: "The saved card", data: agencyRateCardSchema },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "get",
        path: "/profile/agency/portfolio",
        summary: "Your portfolio entries, in display order",
        access: session,
        success: { status: 200, description: "The entries", data: portfolioListSchema },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/profile/agency/portfolio",
        summary: "Add a portfolio entry (files must be your own uploads)",
        access: session,
        body: createPortfolioItemSchema,
        success: { status: 200, description: "The new entry", data: portfolioItemSchema },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "patch",
        path: "/profile/agency/portfolio/{itemId}",
        summary: "Change a portfolio entry",
        access: session,
        body: updatePortfolioItemSchema,
        success: { status: 200, description: "The saved entry", data: portfolioItemSchema },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "delete",
        path: "/profile/agency/portfolio/{itemId}",
        summary: "Remove a portfolio entry",
        access: session,
        success: {
            status: 200,
            description: "Removed",
            data: z.object({ deleted: z.literal(true) }),
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "get",
        path: "/profile/agency/members",
        summary: "Your agency team (owner, managers and members, including pending invitations)",
        access: session,
        success: { status: 200, description: "The team", data: agencyMemberListSchema },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/profile/agency/members",
        summary:
            "Invite an existing account to your agency (owner only; they accept it themselves)",
        access: session,
        body: inviteAgencyMemberSchema,
        success: { status: 200, description: "The pending invitation", data: agencyMemberSchema },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "patch",
        path: "/profile/agency/members/{memberId}",
        summary: "Change a team member's role (owner only)",
        access: session,
        body: changeAgencyMemberRoleSchema,
        success: { status: 200, description: "The updated member", data: agencyMemberSchema },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "delete",
        path: "/profile/agency/members/{memberId}",
        summary: "Remove a team member (owner only; the owner cannot be removed)",
        access: session,
        success: {
            status: 200,
            description: "Removed",
            data: z.object({ removed: z.literal(true) }),
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "get",
        path: "/profile/memberships/invitations",
        summary: "Invitations waiting for you",
        access: session,
        success: { status: 200, description: "Your invitations", data: agencyInvitationListSchema },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/profile/memberships/invitations/{memberId}/accept",
        summary: "Accept an invitation to act for an agency",
        access: session,
        success: { status: 200, description: "The active membership", data: agencyMemberSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "delete",
        path: "/profile/memberships/invitations/{memberId}",
        summary: "Decline an invitation",
        access: session,
        success: {
            status: 200,
            description: "Declined",
            data: z.object({ declined: z.literal(true) }),
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/profile/verification/apply",
        summary: "Mark your agency's verification application ready for review (evidence first)",
        access: session,
        body: applyForVerificationSchema,
        success: {
            status: 200,
            description: "The application after submission",
            data: verificationApplicationSchema,
        },
        errors: [400, 401, 403, 409, 412, 503],
    },
    {
        method: "post",
        path: "/profile/verification/documents",
        summary: "Attach a document to the verification application (a file you own)",
        access: session,
        body: attachVerificationDocumentSchema,
        success: {
            status: 200,
            description: "The application with the document attached",
            data: verificationApplicationSchema,
        },
        errors: [400, 401, 403, 404, 409, 412, 503],
    },
    {
        method: "delete",
        path: "/profile/verification/documents/{mediaId}",
        summary: "Detach a document from the open application",
        access: session,
        success: {
            status: 200,
            description: "Removed",
            data: z.object({ removed: z.literal(true) }),
        },
        errors: [400, 401, 403, 404, 412, 503],
    },
    {
        method: "get",
        path: "/profile/verification",
        summary:
            "Verification status and checks for your account (read model; writes are staff-only)",
        access: session,
        success: {
            status: 200,
            description: "The seven checks, what is pending and what to do next",
            data: verificationSummarySchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/profile/media/{purpose}",
        role: "agency",
        summary:
            "Upload a portfolio image/file or private verification evidence (raw bytes; filename in x-file-name)",
        access: session,
        success: {
            status: 200,
            description: "The uploaded media reference",
            data: profileMediaViewSchema,
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "get",
        path: "/profile/verification/application",
        role: "agency",
        summary:
            "Your agency's current or most recent verification application, including documents and review notes",
        access: session,
        success: {
            status: 200,
            description: "The application, or null when none has been started",
            data: verificationApplicationSchema.nullable(),
        },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/account/deletion",
        summary: "Schedule deletion of your account (14 days; signing in cancels it)",
        access: session,
        body: deleteAccountSchema,
        success: {
            status: 200,
            description: "Deletion scheduled",
            data: z.object({ scheduledFor: iso }),
        },
        errors: [400, 401, 403, 429, 503],
    },
    {
        method: "delete",
        path: "/account/deletion",
        summary: "Cancel a pending account deletion",
        access: session,
        success: { status: 204, description: "No deletion is pending" },
        errors: [401, 503],
    },
    {
        method: "post",
        path: "/account/export",
        summary: "Email a one-time link to download your data",
        access: session,
        success: { status: 202, description: "Link sent" },
        errors: [401, 429, 503],
    },
    {
        method: "post",
        path: "/account/export/download",
        summary: "Download your data with the emailed one-time token",
        access: session,
        body: exportDownloadSchema,
        success: { status: 200, description: "Your data as JSON", data: z.looseObject({}) },
        errors: [400, 401, 429, 503],
    },
    {
        method: "post",
        path: "/logout",
        summary: "End the current session",
        access: session,
        success: { status: 204, description: "Signed out" },
        errors: [401, 503],
    },
    {
        method: "post",
        path: "/logout-all",
        summary: "End every session",
        access: session,
        success: { status: 204, description: "Signed out everywhere" },
        errors: [401, 503],
    },
    {
        method: "post",
        path: "/briefs",
        summary: "Save a project brief as a draft (at least three words, at most 600 characters)",
        access: session,
        body: createBriefSchema,
        success: { status: 200, description: "The draft brief", data: briefSchema },
        errors: [400, 401, 403, 503],
    },
    {
        method: "get",
        path: "/briefs",
        summary: "Your briefs, newest first, a cursor page at a time",
        access: session,
        query: briefListQuerySchema,
        success: {
            status: 200,
            description: "Your briefs with cursor pagination metadata",
            data: z.object({ briefs: z.array(briefSchema), meta: paginationMetaSchema }),
        },
        errors: [400, 401, 403, 503],
    },
    {
        method: "get",
        path: "/briefs/{briefId}",
        summary: "One of your briefs",
        access: session,
        success: { status: 200, description: "The brief", data: briefSchema },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "patch",
        path: "/briefs/{briefId}",
        summary: "Edit a draft brief (compare-and-set on its version)",
        access: session,
        body: updateBriefSchema,
        success: { status: 200, description: "The updated draft", data: briefSchema },
        errors: [400, 401, 403, 404, 409, 412, 503],
    },
    {
        method: "post",
        path: "/briefs/{briefId}/submit",
        summary: "Submit a draft brief (a submitted brief is kept until the account is erased)",
        access: session,
        body: submitBriefSchema,
        success: { status: 200, description: "The submitted brief", data: briefSchema },
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "delete",
        path: "/briefs/{briefId}",
        summary: "Delete one of your draft briefs",
        access: session,
        success: {
            status: 200,
            description: "The deleted brief id",
            data: z.object({ id: z.string() }),
        },
        errors: [400, 401, 403, 404, 412, 503],
    },
    {
        method: "get",
        path: "/briefs/{briefId}/questions",
        summary: "The discovery questions that apply to your answers so far",
        access: session,
        success: {
            status: 200,
            description: "Visible questions with their options",
            data: z.object({
                questions: z.array(
                    z.object({
                        id: z.string(),
                        title: z.string(),
                        options: z.array(z.string()),
                    }),
                ),
            }),
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "get",
        path: "/briefs/{briefId}/scope",
        summary: "The scope derived from your answers, plus the questions still worth asking",
        access: session,
        success: {
            status: 200,
            description: "Answers, derived scope and next questions",
            data: scopeViewSchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "patch",
        path: "/briefs/{briefId}/answers",
        summary: "Save answers and derive the scope in the same write (compare-and-set on version)",
        access: session,
        body: saveAnswersSchema,
        success: { status: 200, description: "The derived scope", data: scopeViewSchema },
        errors: [400, 401, 403, 404, 409, 412, 503],
    },
    {
        method: "get",
        path: "/briefs/{briefId}/scope-pack",
        summary: "The locked Scope Pack version, or null before the first confirmation",
        access: session,
        success: {
            status: 200,
            description:
                "Current locked pack, latest number and whether the derived scope has changed",
            data: currentScopePackSchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "get",
        path: "/briefs/{briefId}/scope-pack/versions",
        summary: "Scope Pack version history, newest first",
        access: session,
        success: {
            status: 200,
            description: "Every locked version with its status and counts",
            data: z.object({ versions: z.array(scopePackSummarySchema) }),
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "get",
        path: "/briefs/{briefId}/scope-pack/versions/{number}",
        summary: "One locked Scope Pack version, exactly as it was confirmed",
        access: session,
        success: { status: 200, description: "The pack snapshot", data: scopePackViewSchema },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/briefs/{briefId}/scope-pack/confirm",
        summary: "Confirm the derived scope and lock the next version (idempotent)",
        access: session,
        success: {
            status: 200,
            description: "The newly locked pack",
            data: scopePackViewSchema,
        },
        errors: [400, 401, 403, 404, 409, 412, 503],
    },
    {
        method: "get",
        path: "/briefs/{briefId}/estimates",
        summary: "The current estimate snapshot and whether anything it is pinned to has changed",
        access: session,
        success: {
            status: 200,
            description: "Current snapshot (if any), latest number, next number and pending change",
            data: currentEstimateSnapshotSchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "get",
        path: "/briefs/{briefId}/estimates/versions",
        summary: "Estimate snapshot history, newest first",
        access: session,
        success: {
            status: 200,
            description: "Every snapshot with its state and gate",
            data: z.object({ versions: z.array(estimateSnapshotSummarySchema) }),
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "get",
        path: "/briefs/{briefId}/estimates/versions/{number}",
        summary: "One estimate snapshot, exactly as it was issued",
        access: session,
        success: {
            status: 200,
            description: "The snapshot with the N-AI-01 gate applied",
            data: estimateSnapshotViewSchema,
        },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/briefs/{briefId}/estimates",
        summary: "Issue an immutable estimate snapshot from the locked Scope Pack (idempotent)",
        access: session,
        body: z.object({}).strict(),
        success: {
            status: 200,
            description: "The newly issued snapshot",
            data: estimateSnapshotViewSchema,
        },
        errors: [400, 401, 403, 404, 409, 412, 503],
    },
];

/** The auth and profile endpoints plus the marketplace journey (P10), all under `/api/v1/auth`. */
export const user_endpoints: readonly UserEndpoint[] = [
    ...core_user_endpoints,
    ...market_endpoints.map((e): UserEndpoint => ({
        method: e.method,
        path: e.path,
        summary: e.summary,
        // The guest quote link is the one market route that carries its capability in the URL, not a session.
        access: e.access === "public" ? { kind: "public" } : { kind: "session" },
        ...(e.role && { role: e.role }),
        ...(e.body && { body: e.body }),
        ...(e.query && { query: e.query }),
        success: e.success,
        errors: e.errors,
    })),
];
