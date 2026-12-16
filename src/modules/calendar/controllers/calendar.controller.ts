import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { calendarService } from "@modules/calendar/services/calendar.service.js";

/** Business-calendar read (M4-T10). The `settings` permission is enforced by the router. */
export class CalendarController {
    public static get = async (_req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await calendarService.snapshot());
    };

    public static requireStaff(req: Request): NonNullable<Request["staff"]> {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        return req.staff;
    }
}
