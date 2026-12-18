import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { EstimateController } from "@modules/estimate/controllers/estimate.controller.js";
import { estimatePreviewSchema } from "@modules/estimate/estimate.schemas.js";

/**
 * Estimate routes (M9-T05), under `library` while the caller is staff: the estimation engine is Product +
 * Estimation territory (RQ-05). The customer-facing estimate (brief → numbers) arrives with M9-T06/M9-T10 and
 * gets its own auth on the customer surface.
 *
 * This is a preview: it computes and returns, it does not persist an estimate snapshot (M9-T11).
 */
export const createEstimateRouter = (): Router => {
    const router = Router();
    router.post(
        "/estimates/preview",
        requireBff(),
        authenticateStaff(),
        requirePermission("library"),
        validateBody(estimatePreviewSchema),
        asyncHandler(EstimateController.preview),
    );
    return router;
};
