import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { SettingsController } from "@modules/settings/controllers/settings.controller.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";

/**
 * Read-only platform-settings surface. `settings` is the approved SA-16
 * permission held by admin only; no new permission or role is introduced.
 * Sections stay pending until their decisions are approved (see the service).
 */
export const createSettingsRouter = (): Router => {
    const router = Router();

    router.get(
        "/settings",
        requireBff(),
        authenticateStaff(),
        requirePermission("settings"),
        asyncHandler(SettingsController.get),
    );

    return router;
};
