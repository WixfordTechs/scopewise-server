import type { ClientSession } from "mongoose";
import { Router, type Request } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { emptyBodySchema } from "@modules/marketplace/marketplace.schemas.js";
import {
    askSchema,
    decideSchema,
    noteSchema,
    reviewHideSchema,
    type DecideInput,
} from "@modules/delivery/delivery.schemas.js";
import type { Party } from "@modules/delivery/delivery.constants.js";
import { staffCursorQuerySchema } from "@modules/delivery/delivery.schemas.js";
import { changeRequestService } from "@modules/delivery/services/change-request.service.js";
import { disputeService } from "@modules/delivery/services/dispute.service.js";
import { reviewModerationService } from "@modules/delivery/services/review-moderation.service.js";

/** P7 staff routes (`moderate`). Every mutation is an idempotent command; none moves money or delivery state. */
const staffOf = (req: Request): NonNullable<Request["staff"]> => {
    if (!req.staff) throw new UnauthorizedError("Authentication required");
    return req.staff;
};
const param = (req: Request, name: string): string => String(req.params[name] ?? "");

export const createDeliveryRouter = (): Router => {
    const router = Router();
    const moderate = [requireBff(), authenticateStaff(), requirePermission("moderate")];

    const command = <T>(
        operationId: string,
        domainGuard: string,
        refType: string,
        message: string,
        run: (ctx: { req: Request; session: ClientSession }) => Promise<T>,
    ) =>
        idempotentCommand(
            { operationId, retentionClass: "standard", domainGuard },
            async ({ req, session }) => ({
                status: 200,
                message,
                data: await run({ req, session }),
                resourceRef: { type: refType, id: param(req, "id") },
            }),
        );

    router.get(
        "/change-requests",
        ...moderate,
        asyncHandler(async (req, res) => {
            ApiResponse.ok(
                res,
                await changeRequestService.snapshot(
                    undefined,
                    staffCursorQuerySchema.parse(req.query).cursor,
                ),
            );
        }),
    );
    router.post(
        "/change-requests/:id/notes",
        ...moderate,
        validateBody(noteSchema),
        command(
            "delivery.change.note",
            "A note is an append; a replay returns the stored answer.",
            "change_request",
            "Note added",
            ({ req, session }) =>
                changeRequestService.addNote(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as { text: string }).text,
                    session,
                ),
        ),
    );
    router.post(
        "/change-requests/:id/nudge",
        ...moderate,
        validateBody(emptyBodySchema),
        command(
            "delivery.change.nudge",
            "One nudge per request per 24 hours by a guarded update.",
            "change_request",
            "Nudge sent",
            ({ req, session }) =>
                changeRequestService.nudge(staffOf(req), param(req, "id"), session),
        ),
    );

    router.get(
        "/disputes",
        ...moderate,
        asyncHandler(async (req, res) => {
            ApiResponse.ok(
                res,
                await disputeService.snapshot(
                    undefined,
                    staffCursorQuerySchema.parse(req.query).cursor,
                ),
            );
        }),
    );
    router.post(
        "/disputes/:id/ask",
        ...moderate,
        validateBody(askSchema),
        command(
            "dispute.ask",
            "One outstanding question at a time by a guarded update.",
            "dispute",
            "Question sent",
            ({ req, session }) => {
                const body = req.body as { who: Party; question: string };
                return disputeService.ask(
                    staffOf(req),
                    param(req, "id"),
                    body.who,
                    body.question,
                    session,
                );
            },
        ),
    );
    router.post(
        "/disputes/:id/decide",
        ...moderate,
        validateBody(decideSchema),
        command(
            "dispute.decide",
            "A dispute is decided once; the command for P8 has a dedupe key per dispute.",
            "dispute",
            "Decision recorded",
            ({ req, session }) =>
                disputeService.decide(
                    staffOf(req),
                    param(req, "id"),
                    req.body as DecideInput,
                    session,
                ),
        ),
    );

    router.post(
        "/marketplace/reviews/:id/publish",
        ...moderate,
        validateBody(emptyBodySchema),
        command(
            "review.publish",
            "Only a pending review is published.",
            "client_review",
            "Review published",
            ({ req, session }) =>
                reviewModerationService.publish(staffOf(req), param(req, "id"), session),
        ),
    );
    router.post(
        "/marketplace/reviews/:id/hide",
        ...moderate,
        validateBody(reviewHideSchema),
        command(
            "review.hide",
            "Only a pending or published review is hidden.",
            "client_review",
            "Review hidden",
            ({ req, session }) =>
                reviewModerationService.hide(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as { reason: string }).reason,
                    session,
                ),
        ),
    );
    router.post(
        "/marketplace/reviews/:id/restore",
        ...moderate,
        validateBody(emptyBodySchema),
        command(
            "review.restore",
            "Only a hidden review is restored.",
            "client_review",
            "Review restored",
            ({ req, session }) =>
                reviewModerationService.restore(staffOf(req), param(req, "id"), session),
        ),
    );
    router.post(
        "/marketplace/reviews/:id/remove",
        ...moderate,
        validateBody(emptyBodySchema),
        command(
            "review.remove",
            "Removal is final and only from hidden.",
            "client_review",
            "Review removed",
            ({ req, session }) =>
                reviewModerationService.remove(staffOf(req), param(req, "id"), session),
        ),
    );

    return router;
};
