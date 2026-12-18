import type { Request, Response } from "express";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { ApiResponse } from "@shared/http/api-response.js";
import {
    reviewListQuerySchema,
    type ApproveReviewInput,
    type ReturnReviewInput,
    type SaveReviewInput,
} from "@modules/review/review.schemas.js";
import { reviewService } from "@modules/review/services/review.service.js";

/**
 * Review Queue controller. It parses nothing except the list query (the two mutations are
 * validated by middleware before the idempotency wrapper) and never reads a role or permission
 * from client input — the guards own that.
 */
export class ReviewController {
    public static list = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const query = reviewListQuerySchema.parse(req.query);
        ApiResponse.ok(res, await reviewService.list(req.staff, query));
    };

    public static summary = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(res, await reviewService.summary(req.staff));
    };

    public static options = async (_req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await reviewService.options());
    };

    public static detail = async (req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await reviewService.detail(String(req.params.reviewId ?? "")));
    };

    public static saveDraft = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const receipt = await reviewService.saveDraft(
            req.staff,
            String(req.params.reviewId ?? ""),
            req.body as SaveReviewInput,
        );
        ApiResponse.ok(res, receipt);
    };

    public static approve = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const receipt = await reviewService.approve(
            req.staff,
            String(req.params.reviewId ?? ""),
            req.body as ApproveReviewInput,
        );
        ApiResponse.ok(res, receipt);
    };

    public static returnToClient = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const receipt = await reviewService.returnToClient(
            req.staff,
            String(req.params.reviewId ?? ""),
            req.body as ReturnReviewInput,
        );
        ApiResponse.ok(res, receipt);
    };
}
