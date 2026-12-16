import type { Request, Response } from "express";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { notificationFeedQuerySchema } from "@modules/notifications/notifications.schemas.js";
import { notificationsService } from "@modules/notifications/notifications.service.js";

const requireStaff = (req: Request): NonNullable<Request["staff"]> => {
    if (!req.staff) throw new UnauthorizedError("Authentication required");
    return req.staff;
};

export class NotificationsController {
    public static getFeed = async (req: Request, res: Response): Promise<void> => {
        const query = notificationFeedQuerySchema.parse(req.query);
        ApiResponse.ok(res, await notificationsService.getFeed(requireStaff(req), query));
    };

    public static markRead = async (req: Request, res: Response): Promise<void> => {
        const receipt = await notificationsService.markRead(
            requireStaff(req),
            String(req.params.notificationId ?? ""),
        );
        ApiResponse.ok(res, receipt);
    };

    public static markAllRead = async (req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await notificationsService.markAllRead(requireStaff(req)));
    };
}
