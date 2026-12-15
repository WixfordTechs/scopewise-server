import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError, ValidationError } from "@shared/errors/app.error.js";
import { rateCardService } from "@modules/rates/services/rate-card.service.js";
import type {
    PublishRateCardInput,
    RateCardVersionsQuery,
    SaveRateCardInput,
} from "@modules/rates/rate-card.schemas.js";

/**
 * Platform rate-card endpoints (M9-T04).
 *
 * Thin: the service owns the draft/version split, the checksum and the immutable publish. The `library`
 * permission (Product + Estimation, RQ-05) is enforced by the router.
 */
export class RateCardController {
    public static snapshot = async (_req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await rateCardService.snapshot());
    };

    public static versions = async (req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(
            res,
            await rateCardService.versions(req.query as unknown as RateCardVersionsQuery),
        );
    };

    public static version = async (req: Request, res: Response): Promise<void> => {
        const version = Number(req.params.version);
        if (!Number.isInteger(version) || version < 1) {
            throw new ValidationError([
                { field: "version", message: "A rate card version is a positive whole number." },
            ]);
        }
        ApiResponse.ok(res, await rateCardService.version(version));
    };

    public static save = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await rateCardService.save(req.staff.id, req.body as SaveRateCardInput),
            {
                message: "Rate card saved as a draft",
            },
        );
    };

    public static publish = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await rateCardService.publish(req.staff.id, req.body as PublishRateCardInput),
            { message: "Published" },
        );
    };
}
