import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError, ValidationError } from "@shared/errors/app.error.js";
import { scopePackService } from "@modules/scope/services/scope-pack.service.js";

/**
 * Scope Pack routes (M9-T10). Reads hand back the locked version, the history and whether the derived scope has
 * moved since; `confirm` locks the next version and is an idempotent command (see the router).
 */
export class ScopePackController {
    public static current = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await scopePackService.current(req.customer.id, String(req.params.briefId ?? "")),
        );
    };

    public static versions = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await scopePackService.versions(req.customer.id, String(req.params.briefId ?? "")),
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
            await scopePackService.version(
                req.customer.id,
                String(req.params.briefId ?? ""),
                number,
            ),
        );
    };
}
