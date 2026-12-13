import type { Request, Response } from "express";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { settingsService } from "@modules/settings/settings.service.js";

export class SettingsController {
    public static get = (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(res, settingsService.get(req.staff));
        return Promise.resolve();
    };
}
