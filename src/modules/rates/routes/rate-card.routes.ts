import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { AgencyRateCardController } from "@modules/rates/controllers/agency-rate-card.controller.js";
import { RateCardController } from "@modules/rates/controllers/rate-card.controller.js";
import {
    publishRateCardSchema,
    saveRateCardSchema,
    type PublishRateCardInput,
    type SaveRateCardInput,
} from "@modules/rates/rate-card.schemas.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { rateCardService } from "@modules/rates/services/rate-card.service.js";

/**
 * Platform rate-card routes (M9-T04), all under `rates`.
 *
 * RQ-05 puts the rate card with Product + Estimation, which is the `library` permission here. A draft save is a
 * versioned record; **publish** is an idempotent command, because it is the moment a new immutable card exists
 * and every future estimate can cite it.
 */
export const createRateCardRouter = (): Router => {
    const router = Router();
    const access = [requireBff(), authenticateStaff(), requirePermission("library")];

    // N-RATE-02: staff who vet agencies read an agency's own card (the agency edits it themselves).
    router.get(
        "/agencies/:agencyId/rates",
        requireBff(),
        authenticateStaff(),
        requirePermission("vet"),
        asyncHandler(AgencyRateCardController.forStaff),
    );

    router.get("/rates", ...access, asyncHandler(RateCardController.snapshot));
    router.get("/rates/versions", ...access, asyncHandler(RateCardController.versions));
    router.get("/rates/versions/:version", ...access, asyncHandler(RateCardController.version));

    router.patch(
        "/rates",
        ...access,
        validateBody(saveRateCardSchema),
        idempotentCommand(
            {
                operationId: "rate_card.save",
                retentionClass: "standard",
                domainGuard:
                    "Compare-and-set on the draft's version (0 = create): a replay either finds the version it wrote or a conflict, never a silent overwrite.",
            },
            async ({ req }) => {
                if (!req.staff) throw new UnauthorizedError("Authentication required");
                const draft = await rateCardService.save(
                    req.staff.id,
                    req.body as SaveRateCardInput,
                );
                return {
                    status: 200,
                    message: "Rate card saved as a draft",
                    data: draft,
                    resourceRef: { type: "rate_card", id: "draft" },
                };
            },
        ),
    );

    router.post(
        "/rates/publish",
        ...access,
        validateBody(publishRateCardSchema),
        idempotentCommand(
            {
                operationId: "rate_card.publish",
                retentionClass: "standard",
                domainGuard:
                    "The version number is claimed by a unique index, so a replay returns the version it created and a simultaneous publish gets a conflict.",
            },
            async ({ req }) => {
                if (!req.staff) throw new UnauthorizedError("Authentication required");
                const published = await rateCardService.publish(
                    req.staff.id,
                    req.body as PublishRateCardInput,
                );
                return {
                    status: 200,
                    message: "Published",
                    data: published,
                    resourceRef: { type: "rate_card", id: String(published.version) },
                };
            },
        ),
    );

    return router;
};
