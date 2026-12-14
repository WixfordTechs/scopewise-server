import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { ReviewController } from "@modules/review/controllers/review.controller.js";
import {
    approveReviewSchema,
    createReviewSchema,
    returnReviewSchema,
    saveReviewSchema,
} from "@modules/review/review.schemas.js";
import type { CreateReviewInput } from "@modules/review/review.schemas.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { reviewService } from "@modules/review/services/review.service.js";

/**
 * Review Queue routes (M5).
 *
 * Permission map (SA-16 — no new keys, X-RBAC-02 = option a):
 * - reading and editing the queue needs `review` (admin, analyst);
 * - deciding a review needs `approve` (admin only: SA-16 makes `approve` admin-exclusive), because
 *   approval is the commercial release gate.
 *
 * The two decisions are idempotent commands (Part H I1/I2, I9): validation runs **before**
 * `idempotentCommand`, the handler runs inside the executor's transaction, and the permanent guard
 * is the compare-and-set on `version` plus the terminal status — so a retry can never decide a
 * review twice, independent of how long the replay record is kept.
 */

const decisionGuard = (status: "approved" | "returned"): string =>
    `compare-and-set on version plus terminal status: only status=open with the presented version can transition to ${status}`;

export const createReviewRouter = (): Router => {
    const router = Router();
    const read = [requireBff(), authenticateStaff(), requirePermission("review")];
    const decide = [requireBff(), authenticateStaff(), requirePermission("approve")];

    // Static paths are declared before `/:reviewId` so the parameter route cannot capture them.
    router.get("/reviews", ...read, asyncHandler(ReviewController.list));
    router.get("/reviews/summary", ...read, asyncHandler(ReviewController.summary));
    router.get("/reviews/options", ...read, asyncHandler(ReviewController.options));
    router.get("/reviews/:reviewId", ...read, asyncHandler(ReviewController.detail));

    // N-PLAN-02: the only creator until M9. A create is not naturally idempotent, so it is a
    // command; the permanent guard is the unique reference plus the terminal, versioned record.
    router.post(
        "/reviews",
        ...read,
        validateBody(createReviewSchema),
        idempotentCommand(
            {
                operationId: "review.create",
                retentionClass: "standard",
                domainGuard:
                    "Server-generated unique reference (unique index, bounded retry) plus the idempotency key for the retry window; a duplicate draft is not a financial or commercial risk.",
            },
            async ({ req, session }) => {
                if (!req.staff) throw new UnauthorizedError("Authentication required");
                const detail = await reviewService.createDraft(
                    req.staff,
                    req.body as CreateReviewInput,
                    session,
                );
                return {
                    status: 201,
                    message: "Review draft created",
                    data: {
                        id: detail.id,
                        status: detail.status,
                        version: detail.version,
                    },
                    resourceRef: { type: "review", id: detail.id },
                };
            },
        ),
    );

    router.patch(
        "/reviews/:reviewId",
        ...read,
        validateBody(saveReviewSchema),
        asyncHandler(ReviewController.saveDraft),
    );

    router.post(
        "/reviews/:reviewId/approve",
        ...decide,
        validateBody(approveReviewSchema),
        idempotentCommand(
            {
                operationId: "review.approve",
                retentionClass: "standard",
                domainGuard: decisionGuard("approved"),
            },
            async ({ req, res, session }) => {
                if (!req.staff) throw new UnauthorizedError("Authentication required");
                const receipt = await reviewService.approve(
                    req.staff,
                    String(req.params.reviewId ?? ""),
                    req.body as { version: number },
                    session,
                );
                return {
                    status: 200,
                    message: "Review approved",
                    data: receipt,
                    resourceRef: { type: "review", id: receipt.id },
                };
            },
        ),
    );

    router.post(
        "/reviews/:reviewId/return",
        ...decide,
        validateBody(returnReviewSchema),
        idempotentCommand(
            {
                operationId: "review.return",
                retentionClass: "standard",
                domainGuard: decisionGuard("returned"),
            },
            async ({ req, session }) => {
                if (!req.staff) throw new UnauthorizedError("Authentication required");
                const receipt = await reviewService.returnToClient(
                    req.staff,
                    String(req.params.reviewId ?? ""),
                    req.body as { version: number; note: string },
                    session,
                );
                return {
                    status: 200,
                    message: "Review returned to the client",
                    data: receipt,
                    resourceRef: { type: "review", id: receipt.id },
                };
            },
        ),
    );

    return router;
};
