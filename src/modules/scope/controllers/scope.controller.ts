import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { scopeService } from "@modules/scope/services/scope.service.js";
import type { SaveAnswersInput } from "@modules/scope/scope.schemas.js";

/**
 * Questions and scope endpoints (M9-T09). The customer is the only actor; the brief id is checked for ownership
 * by the service, so an id from another account is a 404.
 */
export class ScopeController {
    public static questions = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await scopeService.questionsFor(req.customer.id, String(req.params.briefId ?? "")),
        );
    };

    public static get = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await scopeService.getScope(req.customer.id, String(req.params.briefId ?? "")),
        );
    };

    public static saveAnswers = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await scopeService.saveAnswers(
                req.customer.id,
                String(req.params.briefId ?? ""),
                req.body as SaveAnswersInput,
            ),
            { message: "Answers saved and scope derived" },
        );
    };
}
