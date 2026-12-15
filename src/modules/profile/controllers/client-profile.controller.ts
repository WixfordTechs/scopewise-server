import type { Request, Response } from "express";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { clientProfileService } from "@modules/profile/services/client-profile.service.js";
import { agencyProfileService } from "@modules/profile/services/agency-profile.service.js";
import { verificationService } from "@modules/profile/services/verification.service.js";
import {
    clientProfileSchema,
    type UpdateAgencyProfileInput,
    type UpdateClientProfileInput,
} from "@modules/profile/profile.schemas.js";

/**
 * The caller's own marketplace profile (M7-T02).
 *
 * Ownership is implicit: the id always comes from the session, never from the URL, so there is no IDOR
 * surface to forget here (M7-T09 tests the routes that do take an id).
 */
export class ClientProfileController {
    public static get = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const profile = await clientProfileService.get(req.customer.id, req.customer.roles);
        ApiResponse.ok(res, profile);
    };

    public static update = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const profile = await clientProfileService.upsert(
            req.customer.id,
            req.customer.roles,
            req.body as UpdateClientProfileInput,
        );
        ApiResponse.ok(res, profile, { message: "Profile saved" });
    };

    /** Documented in the registry so the OpenAPI response shape and the code cannot drift. */
    public static readonly schema = clientProfileSchema;

    /** M7-T07: one read for both account kinds; an account without a profile is simply unverified. */
    public static verification = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(res, await verificationService.forUser(req.customer.id, req.customer.roles));
    };

    public static getAgency = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(res, await agencyProfileService.get(req.customer.id, req.customer.roles));
    };

    public static updateAgency = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const profile = await agencyProfileService.upsert(
            req.customer.id,
            req.customer.roles,
            req.body as UpdateAgencyProfileInput,
        );
        ApiResponse.ok(res, profile, { message: "Agency profile saved" });
    };
}
