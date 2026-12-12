import { Router } from "express";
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

export const createUserAuthRouter = (): Router => {
    const router = Router();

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
    router.post("/logout", authenticateUser(), asyncHandler(UserAuthController.logout));
    router.post("/logout-all", authenticateUser(), asyncHandler(UserAuthController.logoutAll));

    return router;
};
