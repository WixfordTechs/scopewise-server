import type { Request, Response } from "express";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { searchQuerySchema } from "@modules/search/search.schemas.js";
import { searchService } from "@modules/search/search.service.js";

export class SearchController {
    public static search = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const { q } = searchQuerySchema.parse(req.query);
        const result = await searchService.search(req.staff, q);
        ApiResponse.ok(res, result);
    };
}
