import { Router } from "express";
import { createRateLimiter } from "@shared/rate-limit/rate-limiter.js";
import { asyncHandler } from "@utils/async.handler.js";
import {
    login_ip_max_failures,
    login_ip_window_ms,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import { StaffAuthController } from "@modules/staff-auth/controllers/staff-auth.controller.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import { authenticateStaff } from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";

export const createStaffAuthRouter = (): Router => {
    const router = Router();

    const loginIpLimiter = createRateLimiter({
        name: "staff-login",
        windowMs: login_ip_window_ms,
        limit: login_ip_max_failures,
        shared: true,
        skipSuccessfulRequests: true,
        keyGenerator: (req) => req.staffClient?.ip ?? req.ip ?? "unknown",
    });

    router.use(requireBff());
    router.post("/login", loginIpLimiter, asyncHandler(StaffAuthController.login));
    router.get("/me", authenticateStaff(), StaffAuthController.me);
    router.post("/logout", authenticateStaff(), asyncHandler(StaffAuthController.logout));
    router.post("/logout-all", authenticateStaff(), asyncHandler(StaffAuthController.logoutAll));

    return router;
};
