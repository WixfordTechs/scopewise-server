import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { VerificationController } from "@modules/verification/controllers/verification.controller.js";
import {
    addVerificationNoteSchema,
    assignVerificationSchema,
    setEligibilityRuleSchema,
} from "@modules/verification/verification.staff.schemas.js";
import {
    addVerificationReferenceSchema,
    reviewVerificationDocumentSchema,
    setReferenceStatusSchema,
    setVerificationChecksSchema,
    verificationDecisionSchema,
} from "@modules/verification/verification.schemas.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { verificationApplicationService } from "@modules/verification/services/verification-application.service.js";
import { verificationQueueService } from "@modules/verification/services/verification-queue.service.js";

/**
 * Staff vetting routes (M8-T05), all under `vet`.
 *
 * X-AUTH-03 (4) and N-VET-01 Q6 keep the decision inside `vet`: an analyst owns vetting end to end, so there
 * is no second `approve` gate here (that belongs to the Review Queue's commercial release and is not copied).
 *
 * Mutations that change a decision or a policy are idempotent commands (`idempotentCommand`), with the
 * compare-and-set on `version` as the permanent guard: a retry can never decide an application twice. Notes
 * are append-only and therefore `required` too — a duplicate note is noise, not a duplicate decision.
 */
export const createVerificationRouter = (): Router => {
    const router = Router();
    const vet = [requireBff(), authenticateStaff(), requirePermission("vet")];

    // Static paths first so `/:applicationId` cannot capture them.
    router.get("/verification/applications", ...vet, asyncHandler(VerificationController.list));
    router.get("/verification/summary", ...vet, asyncHandler(VerificationController.summary));
    router.get("/verification/rules", ...vet, asyncHandler(VerificationController.rules));

    router.get(
        "/verification/applications/:applicationId",
        ...vet,
        asyncHandler(VerificationController.detail),
    );
    router.patch(
        "/verification/applications/:applicationId",
        ...vet,
        validateBody(setVerificationChecksSchema),
        asyncHandler(VerificationController.setChecks),
    );
    router.get(
        "/verification/applications/:applicationId/notes",
        ...vet,
        asyncHandler(VerificationController.notes),
    );
    router.post(
        "/verification/applications/:applicationId/assignee",
        ...vet,
        validateBody(assignVerificationSchema),
        asyncHandler(async (req, res) => {
            if (!req.staff) throw new UnauthorizedError("Authentication required");
            const detail = await verificationQueueService.assign(
                String(req.params.applicationId ?? ""),
                (req.body as { assigneeId: string | null }).assigneeId,
                req.staff.id,
            );
            ApiResponse.ok(res, detail, { message: "Assignee saved" });
        }),
    );
    router.post(
        "/verification/applications/:applicationId/notes",
        ...vet,
        validateBody(addVerificationNoteSchema),
        idempotentCommand(
            {
                operationId: "verification.note",
                retentionClass: "standard",
                domainGuard:
                    "Notes are append-only; the same Idempotency-Key replays the first note instead of writing a second identical one.",
            },
            async ({ req }) => {
                if (!req.staff) throw new UnauthorizedError("Authentication required");
                const note = await verificationQueueService.addNote(
                    String(req.params.applicationId ?? ""),
                    req.staff.id,
                    (req.body as { text: string }).text,
                );
                return {
                    status: 201,
                    message: "Note added",
                    data: note,
                    resourceRef: { type: "user", id: note.id },
                };
            },
        ),
    );
    router.post(
        "/verification/applications/:applicationId/references",
        ...vet,
        validateBody(addVerificationReferenceSchema),
        idempotentCommand(
            {
                operationId: "verification.reference.add",
                retentionClass: "standard",
                domainGuard:
                    "Compare-and-set on version: a replayed add either replays its own result or finds a version it did not present.",
            },
            async ({ req }) => {
                if (!req.staff) throw new UnauthorizedError("Authentication required");
                const application = await verificationApplicationService.addReference(
                    String(req.params.applicationId ?? ""),
                    req.staff.id,
                    req.body as never,
                );
                return {
                    status: 200,
                    message: "Reference added",
                    data: application,
                    resourceRef: { type: "user", id: application.id },
                };
            },
        ),
    );
    router.patch(
        "/verification/applications/:applicationId/references/:index",
        ...vet,
        validateBody(setReferenceStatusSchema),
        asyncHandler(VerificationController.setReferenceStatus),
    );
    router.post(
        "/verification/applications/:applicationId/documents/:mediaId/review",
        ...vet,
        validateBody(reviewVerificationDocumentSchema),
        asyncHandler(VerificationController.reviewDocument),
    );
    router.post(
        "/verification/applications/:applicationId/decision",
        ...vet,
        validateBody(verificationDecisionSchema),
        idempotentCommand(
            {
                operationId: "verification.decide",
                retentionClass: "standard",
                domainGuard:
                    "Compare-and-set on version plus the decided status: only an open application at the presented version can be decided.",
            },
            async ({ req }) => {
                if (!req.staff) throw new UnauthorizedError("Authentication required");
                const application = await verificationApplicationService.decide(
                    String(req.params.applicationId ?? ""),
                    req.staff.id,
                    req.body as never,
                );
                return {
                    status: 200,
                    message: "Decision recorded",
                    data: application,
                    resourceRef: { type: "user", id: application.id },
                };
            },
        ),
    );
    router.patch(
        "/verification/rules/:key",
        ...vet,
        validateBody(setEligibilityRuleSchema),
        asyncHandler(VerificationController.setRule),
    );

    return router;
};
