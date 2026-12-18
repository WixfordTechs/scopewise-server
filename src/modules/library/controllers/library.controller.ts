import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError, ValidationError } from "@shared/errors/app.error.js";
import { libraryService } from "@modules/library/services/library.service.js";
import type {
    CreateLibraryFeatureInput,
    LibraryVersionsQuery,
    PublishLibraryInput,
    RemoveLibraryFeatureInput,
    UpdateLibraryFeatureInput,
} from "@modules/library/library.schemas.js";

/**
 * Feature Library endpoints (M9-T03).
 *
 * Thin, like the rest of the staff surface: the service owns versions, checksums and the immutability of a
 * published row, and the router owns the `library` permission. A version number in the path is parsed here and
 * refused as a validation error rather than reaching the query as `NaN`.
 */
export class LibraryController {
    public static snapshot = async (_req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await libraryService.snapshot());
    };

    public static versions = async (req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(
            res,
            await libraryService.versions(req.query as unknown as LibraryVersionsQuery),
        );
    };

    public static version = async (req: Request, res: Response): Promise<void> => {
        const version = Number(req.params.version);
        if (!Number.isInteger(version) || version < 1) {
            throw new ValidationError([
                { field: "version", message: "A library version is a positive whole number." },
            ]);
        }
        ApiResponse.ok(res, await libraryService.version(version));
    };

    public static map = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await libraryService.mapBrief(req.staff.id, (req.body as { text: string }).text),
        );
    };

    public static createFeature = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await libraryService.createFeature(req.staff.id, req.body as CreateLibraryFeatureInput),
            { message: "Feature added to the draft" },
        );
    };

    public static updateFeature = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await libraryService.updateFeature(
                String(req.params.key ?? ""),
                req.staff.id,
                req.body as UpdateLibraryFeatureInput,
            ),
            { message: "Draft feature updated" },
        );
    };

    public static removeFeature = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const body = req.body as RemoveLibraryFeatureInput;
        ApiResponse.ok(
            res,
            await libraryService.removeFeature(
                String(req.params.key ?? ""),
                req.staff.id,
                body.version,
            ),
            { message: "Feature removed from the draft" },
        );
    };

    public static publish = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await libraryService.publish(req.staff.id, req.body as PublishLibraryInput),
            {
                message: "Published",
            },
        );
    };
}
