import { Router } from "express";
import { ipKeyGenerator } from "express-rate-limit";
import { createRateLimiter } from "@shared/rate-limit/rate-limiter.js";
import { asyncHandler } from "@utils/async.handler.js";
import {
    login_ip_max_failures,
    login_ip_window_ms,
    password_forgot_ip_max_requests,
    staff_token_ip_max_requests,
    staff_token_ip_window_ms,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import { StaffAuthController } from "@modules/staff-auth/controllers/staff-auth.controller.js";
import { StaffManagementController } from "@modules/staff-auth/controllers/staff-management.controller.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";

export const createStaffAuthRouter = (): Router => {
    const router = Router();

    const byClientIp = (req: { staffClient?: { ip: string }; ip?: string }): string =>
        ipKeyGenerator(req.staffClient?.ip ?? req.ip ?? "unknown");

    const loginIpLimiter = createRateLimiter({
        name: "staff-login",
        windowMs: login_ip_window_ms,
        limit: login_ip_max_failures,
        shared: true,
        skipSuccessfulRequests: true,
        keyGenerator: byClientIp,
    });

    const tokenLimiter = createRateLimiter({
        name: "staff-token",
        windowMs: staff_token_ip_window_ms,
        limit: staff_token_ip_max_requests,
        shared: true,
        keyGenerator: byClientIp,
    });
    const forgotLimiter = createRateLimiter({
        name: "staff-forgot-password",
        windowMs: staff_token_ip_window_ms,
        limit: password_forgot_ip_max_requests,
        shared: true,
        keyGenerator: byClientIp,
    });

    router.use(requireBff());
    router.post("/login", loginIpLimiter, asyncHandler(StaffAuthController.login));
    const twoFactorLimiter = createRateLimiter({
        name: "staff-two-factor",
        windowMs: login_ip_window_ms,
        limit: login_ip_max_failures * 4,
        shared: true,
        keyGenerator: byClientIp,
    });
    router.post(
        "/2fa/enroll/start",
        twoFactorLimiter,
        asyncHandler(StaffAuthController.twoFactorStart),
    );
    router.post(
        "/2fa/enroll/confirm",
        twoFactorLimiter,
        asyncHandler(StaffAuthController.twoFactorConfirm),
    );
    router.post("/2fa/verify", twoFactorLimiter, asyncHandler(StaffAuthController.twoFactorVerify));
    router.get("/me", authenticateStaff(), StaffAuthController.me);
    router.patch(
        "/me/preferences",
        authenticateStaff(),
        asyncHandler(StaffManagementController.updatePreferences),
    );
    router.post("/logout", authenticateStaff(), asyncHandler(StaffAuthController.logout));
    router.post("/logout-all", authenticateStaff(), asyncHandler(StaffAuthController.logoutAll));

    const canManageStaff = [authenticateStaff(), requirePermission("staff")];
    router.post("/invitations", ...canManageStaff, asyncHandler(StaffAuthController.invite));
    router.post(
        "/invitations/:staffId/resend",
        ...canManageStaff,
        asyncHandler(StaffAuthController.resendInvitation),
    );
    router.post(
        "/invitations/inspect",
        tokenLimiter,
        asyncHandler(StaffAuthController.inspectInvitation),
    );
    router.post(
        "/invitations/accept",
        tokenLimiter,
        asyncHandler(StaffAuthController.acceptInvitation),
    );
    router.post(
        "/password/forgot",
        forgotLimiter,
        asyncHandler(StaffAuthController.forgotPassword),
    );
    router.post("/password/reset", tokenLimiter, asyncHandler(StaffAuthController.resetPassword));

    return router;
};
