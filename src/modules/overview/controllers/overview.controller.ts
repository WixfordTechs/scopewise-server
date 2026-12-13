import type { Request, Response } from "express";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { overviewQuerySchema } from "@modules/overview/overview.schemas.js";
import { overviewService } from "@modules/overview/overview.service.js";

export class OverviewController {
    public static get = (req: Request, res: Response): Promise<void> => {
        const { period } = overviewQuerySchema.parse(req.query);
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(res, overviewService.get(req.staff, period));
        return Promise.resolve();
    };
}
