import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { documentsService } from "@modules/documents/documents.service.js";
import { documentQuerySchema } from "@modules/documents/documents.schemas.js";

/**
 * The review queue's own document export (N-PDF-01, R5-05): staff print the Scope Pack and the issued estimate for a
 * brief while they review it. Reading the queue needs `review`, so the export does too.
 */
export const createDocumentsRouter = (): Router => {
    const router = Router();
    const read = [requireBff(), authenticateStaff(), requirePermission("review")];

    router.get(
        "/briefs/:briefId/documents",
        ...read,
        asyncHandler(async (req, res) => {
            const query = documentQuerySchema.parse(req.query);
            ApiResponse.ok(
                res,
                await documentsService.renderBrief(String(req.params.briefId ?? ""), query.kind),
            );
        }),
    );

    return router;
};
