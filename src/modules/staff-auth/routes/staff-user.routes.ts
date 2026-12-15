import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { StaffUserController } from "@modules/staff-auth/controllers/staff-user.controller.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import {
    reinstateCustomerSchema,
    suspendCustomerSchema,
} from "@modules/user-auth/user-moderation.schemas.js";

/**
 * Customer account management for staff (M6-T08).
 *
 * `moderate` is the same permission the staff suspension endpoints use: this is a Trust & Safety
 * action (X-AUTH-05), not a billing or CRM one. Deletion is absent until DS-11 is decided.
 */
export const createStaffUserRouter = (): Router => {
    const router = Router();
    const guards = [requireBff(), authenticateStaff(), requirePermission("moderate")];

    // `""` keeps the mounted path exactly `/users` (no trailing slash in the route table).
    router.get("", ...guards, asyncHandler(StaffUserController.list));
    router.get("/:userId", ...guards, asyncHandler(StaffUserController.detail));
    router.post(
        "/:userId/suspend",
        ...guards,
        validateBody(suspendCustomerSchema),
        asyncHandler(StaffUserController.suspend),
    );
    router.post(
        "/:userId/reinstate",
        ...guards,
        validateBody(reinstateCustomerSchema),
        asyncHandler(StaffUserController.reinstate),
    );

    return router;
};
