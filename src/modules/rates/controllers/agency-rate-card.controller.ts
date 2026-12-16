import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { agencyRateCardService } from "@modules/rates/services/agency-rate-card.service.js";
import type { SaveAgencyRateCardInput } from "@modules/rates/rate-card.schemas.js";

/** The agency's own rate card (N-RATE-02) and the staff read of it. */
export class AgencyRateCardController {
    public static get = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(res, await agencyRateCardService.get(req.customer.id, req.customer.roles));
    };

    public static save = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const card = await agencyRateCardService.save(
            req.customer.id,
            req.customer.roles,
            req.body as SaveAgencyRateCardInput,
        );
        ApiResponse.ok(res, card, { message: "Rate card saved" });
    };

    public static forStaff = async (req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await agencyRateCardService.forStaff(String(req.params.agencyId)));
    };
}
