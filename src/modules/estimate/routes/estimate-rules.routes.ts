import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import {
    publishEstimateRulesSchema,
    saveEstimateRulesSchema,
    type PublishEstimateRulesInput,
    type SaveEstimateRulesInput,
} from "@modules/estimate/estimate-rules.schemas.js";
import { estimateRulesService } from "@modules/estimate/services/estimate-rules.service.js";

/**
 * Estimation rules (N-EST-03). Product + Estimation staff (`library`) read them; only admins (`settings`) change
 * them, and the admin who saved the draft cannot be the one who publishes it.
 */
export const createEstimateRulesRouter = (): Router => {
    const router = Router();
    const read = [requireBff(), authenticateStaff(), requirePermission("library")];
    const write = [requireBff(), authenticateStaff(), requirePermission("settings")];

    router.get(
        "/estimation/rules",
        ...read,
        asyncHandler(async (_req, res) =>
            ApiResponse.ok(res, await estimateRulesService.snapshot()),
        ),
    );

    router.patch(
        "/estimation/rules",
        ...write,
        validateBody(saveEstimateRulesSchema),
        idempotentCommand(
            {
                operationId: "estimate_rules.save",
                retentionClass: "standard",
                domainGuard:
                    "Compare-and-set on the draft version (0 = create): a replay finds the version it wrote or a conflict.",
            },
            async ({ req }) => {
                if (!req.staff) throw new UnauthorizedError("Authentication required");
                const draft = await estimateRulesService.save(
                    req.staff.id,
                    req.body as SaveEstimateRulesInput,
                );
                return {
                    status: 200,
                    message: "Rules saved as a draft",
                    data: draft,
                    resourceRef: { type: "estimate_rules", id: "draft" },
                };
            },
        ),
    );

    router.post(
        "/estimation/rules/publish",
        ...write,
        validateBody(publishEstimateRulesSchema),
        idempotentCommand(
            {
                operationId: "estimate_rules.publish",
                retentionClass: "standard",
                domainGuard:
                    "The version number is claimed by a unique index, so a replay returns the version it created and a simultaneous publish gets a conflict.",
            },
            async ({ req }) => {
                if (!req.staff) throw new UnauthorizedError("Authentication required");
                const published = await estimateRulesService.publish(
                    req.staff.id,
                    req.body as PublishEstimateRulesInput,
                );
                return {
                    status: 200,
                    message: "Published",
                    data: published,
                    resourceRef: { type: "estimate_rules", id: String(published.version) },
                };
            },
        ),
    );

    return router;
};
