import express, { Router } from "express";
import { ipKeyGenerator } from "express-rate-limit";
import { createRateLimiter } from "@shared/rate-limit/rate-limiter.js";
import { asyncHandler } from "@utils/async.handler.js";
import {
    account_ip_max_requests,
    forgot_ip_max_requests,
    ip_window_ms,
    login_ip_max_failures,
    resend_ip_max_requests,
    reset_ip_max_requests,
    signup_ip_max_requests,
    verify_ip_max_requests,
} from "@modules/user-auth/constants/user-auth.constants.js";
import { UserAuthController } from "@modules/user-auth/controllers/user-auth.controller.js";
import { authenticateUser } from "@modules/user-auth/middleware/user-authenticate.middleware.js";
import { requireUserBff } from "@modules/user-auth/middleware/user-bff.middleware.js";
import { requireUserRole } from "@modules/user-auth/policy/customer-policy.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { ConflictError, NotFoundError, UnauthorizedError } from "@shared/errors/app.error.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { scopePackService } from "@modules/scope/services/scope-pack.service.js";
import { AgencyRateCardController } from "@modules/rates/controllers/agency-rate-card.controller.js";
import {
    captureLeadSchema,
    publicConsultationRequestSchema,
    type CaptureLeadInput,
    type PublicConsultationRequestInput,
} from "@modules/crm/crm.schemas.js";
import { registerMarketRoutes } from "@modules/marketplace/routes/market.customer.routes.js";
import { emptyBodySchema } from "@modules/marketplace/marketplace.schemas.js";
import { legalPageParamSchema, legalService } from "@modules/settings/legal.service.js";
import { consentService } from "@modules/crm/services/consent.service.js";
import { crmService } from "@modules/crm/services/crm.service.js";
import { consultationService } from "@modules/crm/services/consultation.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { userNotificationService } from "@modules/notifications/services/user-notification.service.js";
import {
    notificationPreferenceService,
    type NotificationCategory,
} from "@modules/notifications/services/notification-preference.service.js";
import { updateNotificationPreferencesSchema } from "@modules/notifications/notifications.schemas.js";
import { saveAgencyRateCardSchema } from "@modules/rates/rate-card.schemas.js";
import { ClientProfileController } from "@modules/profile/controllers/client-profile.controller.js";
import { file_upload_body_limit } from "@modules/media/services/file.service.js";
import { requireUploadSlot } from "@shared/media/upload-concurrency.middleware.js";
import {
    applyForVerificationSchema,
    attachVerificationDocumentSchema,
} from "@modules/verification/verification.schemas.js";
import { BriefController } from "@modules/brief/controllers/brief.controller.js";
import { ScopeController } from "@modules/scope/controllers/scope.controller.js";
import { ScopePackController } from "@modules/scope/controllers/scope-pack.controller.js";
import { EstimateSnapshotController } from "@modules/estimate/controllers/estimate-snapshot.controller.js";
import { estimateSnapshotService } from "@modules/estimate/services/estimate-snapshot.service.js";
import { saveAnswersSchema } from "@modules/scope/scope.schemas.js";
import {
    createBriefSchema,
    submitBriefSchema,
    updateBriefSchema,
} from "@modules/brief/brief.schemas.js";
import {
    changeAgencyMemberRoleSchema,
    createPortfolioItemSchema,
    inviteAgencyMemberSchema,
    updateAgencyProfileSchema,
    updateClientProfileSchema,
    updatePortfolioItemSchema,
} from "@modules/profile/profile.schemas.js";

export const createUserAuthRouter = (): Router => {
    const router = Router();
    // M7-T02: the signed-in customer's own marketplace profile. Declared here (rather than as a
    // sub-router) so the endpoint inventory test sees it and the registry cannot drift from reality.
    const clientProfileGuards = [requireUserBff(), authenticateUser(), requireUserRole("client")];
    router.get(
        "/profile/client",
        ...clientProfileGuards,
        asyncHandler(ClientProfileController.get),
    );
    router.patch(
        "/profile/client",
        ...clientProfileGuards,
        validateBody(updateClientProfileSchema),
        asyncHandler(ClientProfileController.update),
    );

    // M7-T03: the agency profile, same guard shape with the agency role.
    const agencyProfileGuards = [requireUserBff(), authenticateUser(), requireUserRole("agency")];
    router.get(
        "/profile/agency",
        ...agencyProfileGuards,
        asyncHandler(ClientProfileController.getAgency),
    );
    router.patch(
        "/profile/agency",
        ...agencyProfileGuards,
        validateBody(updateAgencyProfileSchema),
        asyncHandler(ClientProfileController.updateAgency),
    );

    // X-NOT-01 / M12-T08: the signed-in customer's own in-app bell. Scoped by the session, never by client input.
    const anyCustomer = [requireUserBff(), authenticateUser()];
    const customerId = (req: { customer?: { id: string } }): string => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        return req.customer.id;
    };
    router.get(
        "/notifications",
        ...anyCustomer,
        asyncHandler(async (req, res) => {
            ApiResponse.ok(res, await userNotificationService.feed(customerId(req)));
        }),
    );
    router.post(
        "/notifications/read-all",
        ...anyCustomer,
        asyncHandler(async (req, res) => {
            ApiResponse.ok(res, await userNotificationService.markAllRead(customerId(req)));
        }),
    );
    router.get(
        "/notifications/preferences",
        ...anyCustomer,
        asyncHandler(async (req, res) => {
            ApiResponse.ok(res, await notificationPreferenceService.get(customerId(req)));
        }),
    );
    router.patch(
        "/notifications/preferences",
        ...anyCustomer,
        validateBody(updateNotificationPreferencesSchema),
        asyncHandler(async (req, res) => {
            ApiResponse.ok(
                res,
                await notificationPreferenceService.update(
                    customerId(req),
                    req.body as Partial<Record<NotificationCategory, boolean>>,
                ),
            );
        }),
    );
    router.patch(
        "/notifications/:id/read",
        ...anyCustomer,
        asyncHandler(async (req, res) => {
            ApiResponse.ok(
                res,
                await userNotificationService.markRead(customerId(req), String(req.params.id)),
            );
        }),
    );

    // N-RATE-02: the agency's own rate card. Any member reads it; the owner or a manager saves a new version.
    router.get(
        "/profile/agency/rates",
        ...agencyProfileGuards,
        asyncHandler(AgencyRateCardController.get),
    );
    router.patch(
        "/profile/agency/rates",
        ...agencyProfileGuards,
        validateBody(saveAgencyRateCardSchema),
        asyncHandler(AgencyRateCardController.save),
    );

    // M7-T05: portfolio entries. `itemId` is in the path, so ownership is enforced by the query, not
    // by trusting the id: another agency's item answers 404 exactly like a missing one.
    router.get(
        "/profile/agency/portfolio",
        ...agencyProfileGuards,
        asyncHandler(ClientProfileController.listPortfolio),
    );
    router.post(
        "/profile/agency/portfolio",
        ...agencyProfileGuards,
        validateBody(createPortfolioItemSchema),
        asyncHandler(ClientProfileController.createPortfolio),
    );
    router.patch(
        "/profile/agency/portfolio/:itemId",
        ...agencyProfileGuards,
        validateBody(updatePortfolioItemSchema),
        asyncHandler(ClientProfileController.updatePortfolio),
    );
    router.delete(
        "/profile/agency/portfolio/:itemId",
        ...agencyProfileGuards,
        asyncHandler(ClientProfileController.removePortfolio),
    );

    // M7-T04: agency team membership. Reading the team needs a membership; changing it is the owner's.
    router.get(
        "/profile/agency/members",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("agency"),
        asyncHandler(ClientProfileController.listMembers),
    );
    router.post(
        "/profile/agency/members",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("agency"),
        validateBody(inviteAgencyMemberSchema),
        asyncHandler(ClientProfileController.inviteMember),
    );
    router.patch(
        "/profile/agency/members/:memberId",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("agency"),
        validateBody(changeAgencyMemberRoleSchema),
        asyncHandler(ClientProfileController.changeMemberRole),
    );
    router.delete(
        "/profile/agency/members/:memberId",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("agency"),
        asyncHandler(ClientProfileController.removeMember),
    );

    // M7-T04: the invited person's side. An invitation is accepted by them, never by the owner.
    router.get(
        "/profile/memberships/invitations",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("client", "agency"),
        asyncHandler(ClientProfileController.myInvitations),
    );
    router.post(
        "/profile/memberships/invitations/:memberId/accept",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("client", "agency"),
        asyncHandler(ClientProfileController.acceptInvitation),
    );
    router.delete(
        "/profile/memberships/invitations/:memberId",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("client", "agency"),
        asyncHandler(ClientProfileController.declineInvitation),
    );

    // M7-T07: verification status for either account kind (an account with no profile is unverified).
    router.get(
        "/profile/verification",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("client", "agency"),
        asyncHandler(ClientProfileController.verification),
    );

    // M7/M8: agency-owned media uploads for portfolio entries and verification evidence.
    router.post(
        "/profile/media/:purpose",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("agency"),
        requireUploadSlot(),
        express.raw({ type: () => true, limit: file_upload_body_limit }),
        asyncHandler(ClientProfileController.profileMedia),
    );
    router.get(
        "/profile/verification/application",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("agency"),
        asyncHandler(ClientProfileController.verificationApplication),
    );

    // M8 (N-VET-01): the agency's own side of vetting. Evidence is attached first — that attach is what
    // opens the application — and `apply` marks it ready for review.
    router.post(
        "/profile/verification/apply",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("agency"),
        validateBody(applyForVerificationSchema),
        asyncHandler(ClientProfileController.applyForVerification),
    );
    router.post(
        "/profile/verification/documents",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("agency"),
        validateBody(attachVerificationDocumentSchema),
        asyncHandler(ClientProfileController.attachVerificationDocument),
    );
    router.delete(
        "/profile/verification/documents/:mediaId",
        requireUserBff(),
        authenticateUser(),
        requireUserRole("agency"),
        asyncHandler(ClientProfileController.removeVerificationDocument),
    );
    const byClientIp = (req: { customerClient?: { ip: string }; ip?: string }): string =>
        ipKeyGenerator(req.customerClient?.ip ?? req.ip ?? "unknown");

    const limiter = (name: string, limit: number, skipSuccessfulRequests = false) =>
        createRateLimiter({
            name: `user-${name}`,
            windowMs: ip_window_ms,
            limit,
            shared: true,
            skipSuccessfulRequests,
            keyGenerator: byClientIp,
        });

    router.use(requireUserBff());
    router.post(
        "/signup",
        limiter("signup", signup_ip_max_requests),
        asyncHandler(UserAuthController.signUp),
    );
    // M9-T16: Quick Estimate lead capture. The answer is always the same, so it cannot be used to find out whether an
    // email is already a lead. Refused (412) until legal has set the consent wording.
    router.get(
        "/leads/consent",
        asyncHandler(async (_req, res) => {
            ApiResponse.ok(res, await consentService.get());
        }),
    );
    // S-01: only a published version is ever served; an unpublished page is a plain 404.
    router.get(
        "/legal/:page",
        asyncHandler(async (req, res) => {
            const parsed = legalPageParamSchema.safeParse(req.params.page);
            if (!parsed.success) throw new NotFoundError("This page does not exist.");
            ApiResponse.ok(res, await legalService.published(parsed.data));
        }),
    );
    router.post(
        "/leads/quick-estimate",
        limiter("lead-capture", signup_ip_max_requests),
        validateBody(captureLeadSchema),
        asyncHandler(async (req, res) => {
            const body = req.body as CaptureLeadInput;
            try {
                await withTransaction((session) => crmService.captureQuickEstimate(body, session));
            } catch (error) {
                // A simultaneous capture of the same email lost the race: the lead exists, which is the goal.
                if (!(error instanceof ConflictError)) throw error;
            }
            ApiResponse.ok(res, null, { statusCode: 202, message: "Thanks. We will be in touch." });
        }),
    );
    // R7-04: the public Quick Estimate button asks for a consultation on a lead captured with consent. The answer is
    // always the same, so it cannot be used to find out whether an email is a lead.
    router.post(
        "/leads/consultation-request",
        limiter("lead-capture", signup_ip_max_requests),
        validateBody(publicConsultationRequestSchema),
        asyncHandler(async (req, res) => {
            const body = req.body as PublicConsultationRequestInput;
            await withTransaction((session) =>
                consultationService.requestForEmail(body.email, session),
            );
            ApiResponse.ok(res, null, { statusCode: 202, message: "Thanks. We will be in touch." });
        }),
    );
    router.post(
        "/verify-email",
        limiter("verify-email", verify_ip_max_requests),
        asyncHandler(UserAuthController.verifyEmail),
    );
    router.post(
        "/verify-email/resend",
        limiter("resend-code", resend_ip_max_requests),
        asyncHandler(UserAuthController.resendCode),
    );
    router.post(
        "/login",
        limiter("login", login_ip_max_failures, true),
        asyncHandler(UserAuthController.login),
    );
    router.post(
        "/google",
        limiter("google", verify_ip_max_requests),
        asyncHandler(UserAuthController.google),
    );
    router.post(
        "/password/forgot",
        limiter("forgot-password", forgot_ip_max_requests),
        asyncHandler(UserAuthController.forgotPassword),
    );
    router.post(
        "/password/reset",
        limiter("reset-password", reset_ip_max_requests),
        asyncHandler(UserAuthController.resetPassword),
    );
    router.post(
        "/password/change",
        authenticateUser(),
        asyncHandler(UserAuthController.changePassword),
    );
    router.get("/sessions", authenticateUser(), asyncHandler(UserAuthController.listSessions));
    router.delete(
        "/sessions/:sessionId",
        authenticateUser(),
        asyncHandler(UserAuthController.revokeSession),
    );
    router.get("/me", authenticateUser(), UserAuthController.me);
    router.get("/profile", authenticateUser(), asyncHandler(UserAuthController.profile));
    router.patch("/profile", authenticateUser(), asyncHandler(UserAuthController.updateProfile));
    router.post(
        "/account/deletion",
        authenticateUser(),
        limiter("account", account_ip_max_requests),
        asyncHandler(UserAuthController.requestDeletion),
    );
    router.delete(
        "/account/deletion",
        authenticateUser(),
        asyncHandler(UserAuthController.cancelDeletion),
    );
    router.post(
        "/account/export",
        authenticateUser(),
        limiter("account", account_ip_max_requests),
        asyncHandler(UserAuthController.requestExport),
    );
    router.post(
        "/account/export/download",
        authenticateUser(),
        limiter("account", account_ip_max_requests),
        asyncHandler(UserAuthController.downloadExport),
    );
    // M9-T06: the customer's own brief. Declared here (like the client profile routes) so the endpoint
    // inventory test sees them and the registry cannot drift from what is mounted.
    router.post(
        "/briefs",
        ...clientProfileGuards,
        validateBody(createBriefSchema),
        asyncHandler(BriefController.create),
    );
    router.get("/briefs", ...clientProfileGuards, asyncHandler(BriefController.list));
    router.get("/briefs/:briefId", ...clientProfileGuards, asyncHandler(BriefController.get));
    router.patch(
        "/briefs/:briefId",
        ...clientProfileGuards,
        validateBody(updateBriefSchema),
        asyncHandler(BriefController.update),
    );
    router.post(
        "/briefs/:briefId/submit",
        ...clientProfileGuards,
        validateBody(submitBriefSchema),
        asyncHandler(BriefController.submit),
    );
    router.delete("/briefs/:briefId", ...clientProfileGuards, asyncHandler(BriefController.remove));

    // M9-T09: answers and the scope derived from them, on the customer's own brief.
    router.get(
        "/briefs/:briefId/questions",
        ...clientProfileGuards,
        asyncHandler(ScopeController.questions),
    );
    router.get("/briefs/:briefId/scope", ...clientProfileGuards, asyncHandler(ScopeController.get));
    router.patch(
        "/briefs/:briefId/answers",
        ...clientProfileGuards,
        validateBody(saveAnswersSchema),
        asyncHandler(ScopeController.saveAnswers),
    );

    // M9-T10: Scope Pack versions. Confirming locks the next version as an idempotent command.
    router.get(
        "/briefs/:briefId/scope-pack",
        ...clientProfileGuards,
        asyncHandler(ScopePackController.current),
    );
    router.get(
        "/briefs/:briefId/scope-pack/versions",
        ...clientProfileGuards,
        asyncHandler(ScopePackController.versions),
    );
    router.get(
        "/briefs/:briefId/scope-pack/versions/:number",
        ...clientProfileGuards,
        asyncHandler(ScopePackController.version),
    );
    router.post(
        "/briefs/:briefId/scope-pack/confirm",
        ...clientProfileGuards,
        idempotentCommand(
            {
                operationId: "scope_pack.confirm",
                retentionClass: "standard",
                domainGuard:
                    "The pack row is unique on (brief, number) and at most one row per brief may be locked, so a replay returns the version it locked and a racing confirm gets a conflict instead of a duplicate version.",
            },
            async ({ req, session }) => {
                if (!req.customer) throw new UnauthorizedError("Authentication required");
                const pack = await scopePackService.confirm(
                    req.customer.id,
                    String(req.params.briefId ?? ""),
                    { session },
                );
                return {
                    status: 200,
                    message: `Scope Pack ${pack.label} locked`,
                    data: pack,
                    resourceRef: { type: "scope_pack", id: `${pack.briefId}:${pack.number}` },
                };
            },
        ),
    );

    // M9-T11: immutable estimate snapshots from the locked Scope Pack. Creating one is an idempotent command.
    router.get(
        "/briefs/:briefId/estimates",
        ...clientProfileGuards,
        asyncHandler(EstimateSnapshotController.current),
    );
    router.get(
        "/briefs/:briefId/estimates/versions",
        ...clientProfileGuards,
        asyncHandler(EstimateSnapshotController.versions),
    );
    router.get(
        "/briefs/:briefId/estimates/versions/:number",
        ...clientProfileGuards,
        asyncHandler(EstimateSnapshotController.version),
    );
    router.post(
        "/briefs/:briefId/estimates",
        ...clientProfileGuards,
        // The server prices the locked Scope Pack; a client cannot post hours or a total.
        validateBody(emptyBodySchema),
        idempotentCommand(
            {
                operationId: "estimate.create",
                retentionClass: "standard",
                domainGuard:
                    "Snapshots are unique on (brief, number) and at most one per brief is current, so a replay returns the snapshot it created and a racing create gets a conflict instead of a duplicate number.",
            },
            async ({ req, session }) => {
                if (!req.customer) throw new UnauthorizedError("Authentication required");
                const snapshot = await estimateSnapshotService.create(
                    req.customer.id,
                    String(req.params.briefId ?? ""),
                    { session },
                );
                return {
                    status: 200,
                    message: `Estimate #${snapshot.number} stored`,
                    data: snapshot,
                    resourceRef: {
                        type: "estimate_snapshot",
                        id: `${snapshot.briefId}:${snapshot.number}`,
                    },
                };
            },
        ),
    );

    router.post("/logout", authenticateUser(), asyncHandler(UserAuthController.logout));
    router.post("/logout-all", authenticateUser(), asyncHandler(UserAuthController.logoutAll));

    // P10: the customer marketplace journey (projects, bids, hiring, milestones).
    registerMarketRoutes(router);

    return router;
};
