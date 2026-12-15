import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { estimateService } from "@modules/estimate/services/estimate.service.js";
import type { EstimatePreviewInput } from "@modules/estimate/estimate.schemas.js";

/**
 * Estimate preview (M9-T05).
 *
 * A **read** in behaviour and a POST in shape because it carries a feature set and the raw answers. It writes
 * nothing, so it has no audit event and no idempotency key; the estimate snapshots that must be kept (M9-T11)
 * will be their own command.
 */
export class EstimateController {
    public static preview = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await estimateService.preview(req.body as EstimatePreviewInput, req.staff.id),
        );
    };
}
