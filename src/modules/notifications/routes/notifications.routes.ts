import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { NotificationsController } from "@modules/notifications/controllers/notifications.controller.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import { authenticateStaff } from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";

/**
 * Session-scoped staff notification routes (M4-T04, X-NOT-01).
 *
 * No permission is required or invented: the bell is the caller's own (recipient = session staff
 * id), decided by SA-19 staff-wide scope plus the per-recipient boundary. Any signed-in staff
 * member may read their own feed and mark their own rows read; there is no way to address another
 * member's rows. `read-all` is declared before `/:notificationId/read` so the parameter route can
 * never capture it.
 */
export const createNotificationsRouter = (): Router => {
    const router = Router();
    const own = [requireBff(), authenticateStaff()];

    router.get("/notifications", ...own, asyncHandler(NotificationsController.getFeed));
    router.post(
        "/notifications/read-all",
        ...own,
        asyncHandler(NotificationsController.markAllRead),
    );
    router.patch(
        "/notifications/:notificationId/read",
        ...own,
        asyncHandler(NotificationsController.markRead),
    );

    return router;
};
