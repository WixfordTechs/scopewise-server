import type { Request, Response } from "express";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { userModerationService } from "@modules/user-auth/services/user-moderation.service.js";
import type {
    DeleteCustomerInput,
    ReinstateCustomerInput,
    StaffCustomerQuery,
    SuspendCustomerInput,
} from "@modules/user-auth/user-moderation.schemas.js";

/**
 * Staff-facing customer account endpoints (M6-T08, N-ADM-01).
 *
 * Reads and writes both require the `moderate` permission: the list exposes customer email addresses,
 * and the only reason that surface exists is moderation (X-AUTH-05). Support and admin hold it today.
 */
export class StaffUserController {
    public static list = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const result = await userModerationService.list(
            req.staff,
            req.query as unknown as StaffCustomerQuery,
        );
        ApiResponse.ok(res, result);
    };

    public static detail = async (req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await userModerationService.detail(req.params.userId as string));
    };

    public static suspend = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const customer = await userModerationService.suspend(
            req.staff,
            req.params.userId as string,
            req.body as SuspendCustomerInput,
        );
        ApiResponse.ok(res, customer, { message: "Account suspended" });
    };

    public static reinstate = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const customer = await userModerationService.reinstate(
            req.staff,
            req.params.userId as string,
            req.body as ReinstateCustomerInput,
        );
        ApiResponse.ok(res, customer, { message: "Account reinstated" });
    };

    public static erase = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const customer = await userModerationService.delete(
            req.staff,
            req.params.userId as string,
            req.body as DeleteCustomerInput,
        );
        ApiResponse.ok(res, customer, { message: "Account erased" });
    };
}
