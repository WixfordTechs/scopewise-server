import type { Request, Response } from "express";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { notificationFeedQuerySchema } from "@modules/notifications/notifications.schemas.js";
import { notificationsService } from "@modules/notifications/notifications.service.js";

export class NotificationsController {
    public static getFeed = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const { limit } = notificationFeedQuerySchema.parse(req.query);
        const feed = await notificationsService.getFeed(req.staff, limit);
        ApiResponse.ok(res, feed);
    };
}
