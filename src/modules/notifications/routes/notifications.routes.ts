import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { NotificationsController } from "@modules/notifications/controllers/notifications.controller.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import { authenticateStaff } from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";

/**
 * Session-scoped staff notification feed (M4-T04).
 *
 * No permission is required or invented: the feed is the caller's own
 * (recipient = session staff id), decided by SA-19 staff-wide scope plus the
 * per-recipient boundary. Any signed-in staff member may read their own
 * feed; there is no way to address another member's feed.
 */
export const createNotificationsRouter = (): Router => {
    const router = Router();

    router.get(
        "/notifications",
        requireBff(),
        authenticateStaff(),
        asyncHandler(NotificationsController.getFeed),
    );

    return router;
};
