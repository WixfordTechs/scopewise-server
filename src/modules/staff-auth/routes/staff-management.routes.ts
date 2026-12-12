import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { StaffManagementController } from "@modules/staff-auth/controllers/staff-management.controller.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";

export const createStaffManagementRouter = (): Router => {
    const router = Router();
    const guards = [requireBff(), authenticateStaff(), requirePermission("staff")];

    router.get("/permissions", ...guards, StaffManagementController.permissionMatrix);
    router.get("/members", ...guards, asyncHandler(StaffManagementController.list));
    router.patch(
        "/members/:staffId/role",
        ...guards,
        asyncHandler(StaffManagementController.changeRole),
    );
    router.post(
        "/members/:staffId/suspend",
        ...guards,
        asyncHandler(StaffManagementController.suspend),
    );
    router.post(
        "/members/:staffId/reactivate",
        ...guards,
        asyncHandler(StaffManagementController.reactivate),
    );
    router.post(
        "/members/:staffId/2fa/reset",
        ...guards,
        asyncHandler(StaffManagementController.resetTwoFactor),
    );
    router.get("/sessions", ...guards, asyncHandler(StaffManagementController.listSessions));
    router.delete(
        "/sessions/:sessionId",
        ...guards,
        asyncHandler(StaffManagementController.revokeSession),
    );

    router.get(
        "/audit",
        requireBff(),
        authenticateStaff(),
        requirePermission("audit"),
        asyncHandler(StaffManagementController.listAudit),
    );

    return router;
};
