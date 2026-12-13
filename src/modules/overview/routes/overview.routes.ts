import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { OverviewController } from "@modules/overview/controllers/overview.controller.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";

/**
 * Read-only overview surface. `review` is the approved permission held by
 * exactly the two roles the dashboard renders (admin and analyst); no new
 * permission or role is introduced.
 */
export const createOverviewRouter = (): Router => {
    const router = Router();

    router.get(
        "/overview",
        requireBff(),
        authenticateStaff(),
        requirePermission("review"),
        asyncHandler(OverviewController.get),
    );

    return router;
};
