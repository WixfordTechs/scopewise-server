import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import type { StaffDoc } from "@modules/staff-auth/models/staff.model.js";
import { role_permissions } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { staffAuthService } from "@modules/staff-auth/services/staff-auth.service.js";
import { loginSchema } from "@modules/staff-auth/validations/staff-auth.validation.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";

const toProfile = (staff: StaffDoc) => ({
    id: staff._id.toString(),
    email: staff.email,
    name: staff.name ?? null,
    role: staff.role,
    permissions: role_permissions[staff.role],
    sessionIdleMinutes: staff.sessionIdleMinutes,
    twoFactorEnabled: staff.twoFactorEnabled,
});

const currentStaff = (req: Request): AuthenticatedStaff => {
    if (!req.staff) throw new UnauthorizedError("Authentication required");
    return req.staff;
};

export class StaffAuthController {
    public static login = async (req: Request, res: Response): Promise<void> => {
        const input = loginSchema.parse(req.body);
        const client = req.staffClient ?? { ip: req.ip ?? "unknown" };
        const result = await staffAuthService.login(input, client);

        ApiResponse.ok(
            res,
            {
                token: result.token,
                sessionExpiresAt: result.sessionExpiresAt,
                staff: toProfile(result.staff),
            },
            { message: "Signed in" },
        );
    };

    public static me = (req: Request, res: Response): void => {
        const staff = currentStaff(req);
        ApiResponse.ok(res, {
            id: staff.id,
            email: staff.email,
            name: staff.name ?? null,
            role: staff.role,
            permissions: staff.permissions,
            sessionIdleMinutes: staff.sessionIdleMinutes,
            twoFactorEnabled: staff.twoFactorEnabled,
            sessionExpiresAt: staff.sessionExpiresAt,
            idleExpiresAt: staff.idleExpiresAt,
        });
    };

    public static logout = async (req: Request, res: Response): Promise<void> => {
        await staffAuthService.logout(currentStaff(req).sessionId);
        ApiResponse.noContent(res);
    };

    public static logoutAll = async (req: Request, res: Response): Promise<void> => {
        await staffAuthService.logoutAll(currentStaff(req).id);
        ApiResponse.noContent(res);
    };
}
