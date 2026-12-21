import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { briefService } from "@modules/brief/services/brief.service.js";
import {
    briefListQuerySchema,
    type CreateBriefInput,
    type SubmitBriefInput,
    type UpdateBriefInput,
} from "@modules/brief/brief.schemas.js";

/**
 * Customer brief endpoints (M9-T06).
 *
 * The signed-in customer is the only actor: the id comes from the session, never from the body, so one account
 * cannot read or edit another's brief.
 */
export class BriefController {
    public static create = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await briefService.create(req.customer.id, req.body as CreateBriefInput),
            {
                message: "Brief saved as a draft",
            },
        );
    };

    public static list = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const query = briefListQuerySchema.parse(req.query);
        ApiResponse.ok(res, await briefService.list(req.customer.id, query));
    };

    public static get = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await briefService.get(req.customer.id, String(req.params.briefId ?? "")),
        );
    };

    public static update = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await briefService.update(
                req.customer.id,
                String(req.params.briefId ?? ""),
                req.body as UpdateBriefInput,
            ),
            { message: "Brief updated" },
        );
    };

    public static submit = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const body = req.body as SubmitBriefInput;
        ApiResponse.ok(
            res,
            await briefService.submit(
                req.customer.id,
                String(req.params.briefId ?? ""),
                body.version,
            ),
            { message: "Brief submitted" },
        );
    };

    public static remove = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await briefService.remove(req.customer.id, String(req.params.briefId ?? "")),
            {
                message: "Draft deleted",
            },
        );
    };
}
