import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError, ValidationError } from "@shared/errors/app.error.js";
import { estimateSnapshotService } from "@modules/estimate/services/estimate-snapshot.service.js";

/**
 * Customer estimate snapshot routes (M9-T11). `current` shows the live snapshot (and whether anything it is
 * pinned to has moved), `versions` is the history and `version` one snapshot; creating one is an idempotent
 * command in the router.
 */
export class EstimateSnapshotController {
    public static current = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await estimateSnapshotService.current(
                req.customer.id,
                String(req.params.briefId ?? ""),
            ),
        );
    };

    public static versions = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await estimateSnapshotService.history(
                req.customer.id,
                String(req.params.briefId ?? ""),
            ),
        );
    };

    public static version = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const number = Number(req.params.number);
        if (!Number.isInteger(number) || number < 1) {
            throw new ValidationError([
                { field: "number", message: "Version must be a whole number." },
            ]);
        }
        ApiResponse.ok(
            res,
            await estimateSnapshotService.byNumber(
                req.customer.id,
                String(req.params.briefId ?? ""),
                number,
            ),
        );
    };
}
