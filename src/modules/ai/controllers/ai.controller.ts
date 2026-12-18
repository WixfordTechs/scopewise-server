import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { aiService } from "@modules/ai/services/ai.service.js";
import type { GoldenCasesQuery } from "@modules/ai/ai.schemas.js";

/** AI governance reads and the evaluation run (M9-T14). The `library` permission is enforced by the router. */
export class AiController {
    public static snapshot = async (_req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await aiService.snapshot());
    };

    public static goldenCases = async (req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await aiService.goldenCases(req.query as unknown as GoldenCasesQuery));
    };

    public static evaluate =
        (target: "pending" | "live") =>
        async (req: Request, res: Response): Promise<void> => {
            const staff = AiController.requireStaff(req);
            ApiResponse.ok(res, await aiService.evaluate(staff.id, target));
        };

    public static requireStaff(req: Request): NonNullable<Request["staff"]> {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        return req.staff;
    }
}
