import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { LibraryController } from "@modules/library/controllers/library.controller.js";
import {
    createLibraryFeatureSchema,
    mapBriefSchema,
    publishLibrarySchema,
    removeLibraryFeatureSchema,
    updateLibraryFeatureSchema,
} from "@modules/library/library.schemas.js";
import type { CreateLibraryFeatureInput } from "@modules/library/library.schemas.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { libraryService } from "@modules/library/services/library.service.js";

/**
 * Feature Library routes (M9-T03), all under `library`.
 *
 * RQ-05/RQ-06 give the hour library to Product + Estimation, which in this codebase is the `library` permission
 * (admin and analyst). Editing a draft and publishing it are different acts with different consequences:
 *
 * - a draft edit is a versioned record (compare-and-set), not a command: nothing outside the screen reads it;
 * - **publish** is an idempotent command with its audit event, because it is the moment a new immutable version
 *   exists and every future estimate can cite it.
 */
export const createLibraryRouter = (): Router => {
    const router = Router();
    const library = [requireBff(), authenticateStaff(), requirePermission("library")];

    // Static paths before `/:version` and `/:key` so neither can capture the other.
    router.get("/library", ...library, asyncHandler(LibraryController.snapshot));
    // Read-only despite the verb: the text travels in a body, not in a URL that logs would keep.
    router.post(
        "/library/map",
        ...library,
        validateBody(mapBriefSchema),
        asyncHandler(LibraryController.map),
    );
    router.get("/library/versions", ...library, asyncHandler(LibraryController.versions));
    router.get("/library/versions/:version", ...library, asyncHandler(LibraryController.version));

    router.post(
        "/library/publish",
        ...library,
        validateBody(publishLibrarySchema),
        idempotentCommand(
            {
                operationId: "library.publish",
                retentionClass: "standard",
                domainGuard:
                    "The version number is claimed by a unique index, so a replay returns the version it created and a second analyst publishing at the same instant gets a conflict instead of version 8.",
            },
            async ({ req }) => {
                if (!req.staff) throw new UnauthorizedError("Authentication required");
                const published = await libraryService.publish(
                    req.staff.id,
                    req.body as { note?: string },
                );
                return {
                    status: 200,
                    message: "Published",
                    data: published,
                    resourceRef: { type: "library", id: String(published.version) },
                };
            },
        ),
    );

    router.post(
        "/library/features",
        ...library,
        validateBody(createLibraryFeatureSchema),
        idempotentCommand(
            {
                operationId: "library.feature_create",
                retentionClass: "standard",
                domainGuard:
                    "The feature key is unique, so a replay of the same key finds the row it created rather than a duplicate.",
            },
            async ({ req }) => {
                if (!req.staff) throw new UnauthorizedError("Authentication required");
                const created = await libraryService.createFeature(
                    req.staff.id,
                    req.body as CreateLibraryFeatureInput,
                );
                return {
                    status: 200,
                    message: "Feature added to the draft",
                    data: created,
                    resourceRef: { type: "library", id: created.key },
                };
            },
        ),
    );

    router.patch(
        "/library/features/:key",
        ...library,
        validateBody(updateLibraryFeatureSchema),
        asyncHandler(LibraryController.updateFeature),
    );

    router.delete(
        "/library/features/:key",
        ...library,
        validateBody(removeLibraryFeatureSchema),
        asyncHandler(LibraryController.removeFeature),
    );

    return router;
};
