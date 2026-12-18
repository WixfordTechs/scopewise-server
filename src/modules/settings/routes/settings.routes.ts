import { Router } from "express";
import { validateBody } from "@middleware/validate.middleware.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { InvalidIdError } from "@shared/errors/app.error.js";
import {
    legalPageParamSchema,
    legalService,
    publishLegalSchema,
    saveLegalDraftSchema,
} from "@modules/settings/legal.service.js";
import { asyncHandler } from "@utils/async.handler.js";
import { SettingsController } from "@modules/settings/controllers/settings.controller.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";

/**
 * Read-only platform-settings surface. `settings` is the approved SA-16
 * permission held by admin only; no new permission or role is introduced.
 * Sections stay pending until their decisions are approved (see the service).
 */
export const createSettingsRouter = (): Router => {
    const router = Router();

    router.get(
        "/settings",
        requireBff(),
        authenticateStaff(),
        requirePermission("settings"),
        asyncHandler(SettingsController.get),
    );

    const guard = [requireBff(), authenticateStaff(), requirePermission("settings")];
    const page = (raw: unknown) => {
        const parsed = legalPageParamSchema.safeParse(raw);
        if (!parsed.success) throw new InvalidIdError("That legal page does not exist.");
        return parsed.data;
    };
    const actor = (req: { staff?: { id: string } }): string => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        return req.staff.id;
    };

    router.get(
        "/settings/legal",
        ...guard,
        asyncHandler(async (_req, res) => ApiResponse.ok(res, await legalService.snapshot())),
    );
    router.patch(
        "/settings/legal/:page/draft",
        ...guard,
        validateBody(saveLegalDraftSchema),
        idempotentCommand(
            {
                operationId: "settings.legal.save_draft",
                retentionClass: "standard",
                domainGuard: "Compare-and-set on the draft revision (0 = first draft).",
            },
            async ({ req, session }) => ({
                status: 200,
                message: "Draft saved",
                data: await legalService.saveDraft(
                    actor(req),
                    page(req.params.page),
                    req.body as never,
                    session,
                ),
                resourceRef: { type: "settings", id: `legal:${String(req.params.page)}` },
            }),
        ),
    );
    router.post(
        "/settings/legal/:page/publish",
        ...guard,
        validateBody(publishLegalSchema),
        idempotentCommand(
            {
                operationId: "settings.legal.publish",
                retentionClass: "standard",
                domainGuard:
                    "The draft revision must match; a published draft is cleared, so a second publish finds none.",
            },
            async ({ req, session }) => ({
                status: 200,
                message: "Page published",
                data: await legalService.publish(
                    actor(req),
                    page(req.params.page),
                    req.body as never,
                    session,
                ),
                resourceRef: { type: "settings", id: `legal:${String(req.params.page)}` },
            }),
        ),
    );

    return router;
};
