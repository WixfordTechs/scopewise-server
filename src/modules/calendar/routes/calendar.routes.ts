import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { CalendarController } from "@modules/calendar/controllers/calendar.controller.js";
import { saveCalendarSchema, type SaveCalendarInput } from "@modules/calendar/calendar.schemas.js";
import { calendarService } from "@modules/calendar/services/calendar.service.js";

/**
 * Business-calendar routes (M4-T10, N-CAL-01), under the `settings` permission (admin only, SA-16).
 *
 * The save is an idempotent command: a retried PATCH replays the stored answer instead of reporting
 * a version conflict against its own first success. The permanent guard is the compare-and-set on
 * `version` (0 = first save, protected by the unique `key` index).
 */
export const createCalendarRouter = (): Router => {
    const router = Router();
    const access = [requireBff(), authenticateStaff(), requirePermission("settings")];

    router.get("/settings/calendar", ...access, asyncHandler(CalendarController.get));

    router.patch(
        "/settings/calendar",
        ...access,
        validateBody(saveCalendarSchema),
        idempotentCommand(
            {
                operationId: "settings.calendar.save",
                retentionClass: "standard",
                domainGuard:
                    "Compare-and-set on the calendar's version (0 = first save, unique key): a replay finds the version it wrote or a conflict, never a silent overwrite.",
            },
            async ({ req, session }) => {
                const staff = CalendarController.requireStaff(req);
                const saved = await calendarService.save(
                    staff.id,
                    req.body as SaveCalendarInput,
                    session,
                );
                return {
                    status: 200,
                    message: "Business calendar saved",
                    data: saved,
                    resourceRef: { type: "settings", id: "calendar" },
                };
            },
        ),
    );

    return router;
};
