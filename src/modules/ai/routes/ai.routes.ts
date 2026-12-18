import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { AiController } from "@modules/ai/controllers/ai.controller.js";
import {
    aiStateVersionSchema,
    createGoldenCaseSchema,
    proposeAiSchema,
    saveAiSettingsSchema,
    type AiStateVersionInput,
    type CreateGoldenCaseInput,
    type ProposeAiInput,
    type SaveAiSettingsInput,
} from "@modules/ai/ai.schemas.js";
import { aiService } from "@modules/ai/services/ai.service.js";

/**
 * AI cost and quality routes (M9-T14), under the `library` permission (Product + Estimation, RQ-05/N-AI-02).
 *
 * Every state change is an idempotent command except the evaluation run: that one calls a provider (once there is
 * one), which is external work and must not sit inside a database transaction. A rerun simply records a new run.
 */
export const createAiRouter = (): Router => {
    const router = Router();
    const access = [requireBff(), authenticateStaff(), requirePermission("library")];

    router.get("/ai", ...access, asyncHandler(AiController.snapshot));
    router.get("/ai/golden-cases", ...access, asyncHandler(AiController.goldenCases));

    router.patch(
        "/ai/settings",
        ...access,
        validateBody(saveAiSettingsSchema),
        idempotentCommand(
            {
                operationId: "ai.settings.save",
                retentionClass: "standard",
                domainGuard:
                    "Compare-and-set on the settings version (0 = first save): a replay finds the version it wrote or a conflict.",
            },
            async ({ req, session }) => {
                const staff = AiController.requireStaff(req);
                return {
                    status: 200,
                    message: "AI limits saved",
                    data: await aiService.saveSettings(
                        staff.id,
                        req.body as SaveAiSettingsInput,
                        session,
                    ),
                    resourceRef: { type: "ai", id: "settings" },
                };
            },
        ),
    );

    router.post(
        "/ai/proposals",
        ...access,
        validateBody(proposeAiSchema),
        idempotentCommand(
            {
                operationId: "ai.proposal.create",
                retentionClass: "standard",
                domainGuard:
                    "Compare-and-set on the AI state version, and the new config version is claimed by a unique index.",
            },
            async ({ req, session }) => {
                const staff = AiController.requireStaff(req);
                return {
                    status: 200,
                    message: "Change proposed",
                    data: await aiService.propose(staff.id, req.body as ProposeAiInput, session),
                    resourceRef: { type: "ai", id: "pending" },
                };
            },
        ),
    );

    router.post(
        "/ai/proposals/discard",
        ...access,
        validateBody(aiStateVersionSchema),
        idempotentCommand(
            {
                operationId: "ai.proposal.discard",
                retentionClass: "standard",
                domainGuard: "Compare-and-set on the AI state version.",
            },
            async ({ req, session }) => {
                const staff = AiController.requireStaff(req);
                return {
                    status: 200,
                    message: "Pending change discarded",
                    data: await aiService.discard(
                        staff.id,
                        req.body as AiStateVersionInput,
                        session,
                    ),
                    resourceRef: { type: "ai", id: "pending" },
                };
            },
        ),
    );

    router.post(
        "/ai/proposals/evaluate",
        ...access,
        asyncHandler(AiController.evaluate("pending")),
    );
    router.post("/ai/live/evaluate", ...access, asyncHandler(AiController.evaluate("live")));

    router.post(
        "/ai/proposals/make-live",
        ...access,
        validateBody(aiStateVersionSchema),
        idempotentCommand(
            {
                operationId: "ai.proposal.make_live",
                retentionClass: "standard",
                domainGuard:
                    "Compare-and-set on the AI state version: a replay returns the stored answer, a second admin gets a conflict.",
            },
            async ({ req, session }) => {
                const staff = AiController.requireStaff(req);
                return {
                    status: 200,
                    message: "Configuration is live",
                    data: await aiService.makeLive(
                        staff.id,
                        req.body as AiStateVersionInput,
                        session,
                    ),
                    resourceRef: { type: "ai", id: "live" },
                };
            },
        ),
    );

    router.post(
        "/ai/golden-cases",
        ...access,
        validateBody(createGoldenCaseSchema),
        idempotentCommand(
            {
                operationId: "ai.golden_case.create",
                retentionClass: "standard",
                domainGuard:
                    "The case number is claimed by a unique index, so a replay returns the stored answer and a race gets a conflict.",
            },
            async ({ req, session }) => {
                const staff = AiController.requireStaff(req);
                return {
                    status: 200,
                    message: "Case added",
                    data: await aiService.addGoldenCase(
                        staff.id,
                        req.body as CreateGoldenCaseInput,
                        session,
                    ),
                    resourceRef: { type: "ai", id: "golden" },
                };
            },
        ),
    );

    router.delete(
        "/ai/golden-cases/:caseId",
        ...access,
        idempotentCommand(
            {
                operationId: "ai.golden_case.archive",
                retentionClass: "standard",
                domainGuard:
                    "Archiving an archived case is a no-op, so a repeat is the same outcome.",
            },
            async ({ req, session }) => {
                const staff = AiController.requireStaff(req);
                const caseId = String(req.params.caseId);
                await aiService.archiveGoldenCase(staff.id, caseId, session);
                return {
                    status: 200,
                    message: "Case archived",
                    data: { id: caseId, archived: true },
                    resourceRef: { type: "ai", id: caseId },
                };
            },
        ),
    );

    return router;
};
