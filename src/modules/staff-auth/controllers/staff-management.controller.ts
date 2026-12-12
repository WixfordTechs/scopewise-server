import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import type { StaffDoc } from "@modules/staff-auth/models/staff.model.js";
import {
    role_permissions,
    staff_permissions,
    staff_roles,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import { staffManagementService } from "@modules/staff-auth/services/staff-management.service.js";
import { staffAuditService } from "@modules/staff-auth/services/staff-audit.service.js";
import { auditQuerySchema } from "@modules/staff-auth/validations/staff-audit.validation.js";
import {
    changeRoleSchema,
    preferencesSchema,
} from "@modules/staff-auth/validations/staff-management.validation.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";

const actorOf = (req: Request): AuthenticatedStaff => {
    if (!req.staff) throw new UnauthorizedError("Authentication required");
    return req.staff;
};

const toMember = (staff: StaffDoc, lastActiveAt: Date | null = null) => ({
    id: staff._id.toString(),
    email: staff.email,
    name: staff.name ?? null,
    role: staff.role,
    status: staff.status,
    twoFactorEnabled: staff.twoFactorEnabled,
    lastLoginAt: staff.lastLoginAt ?? null,
    lastActiveAt,
    createdAt: staff.createdAt,
});

const staffIdOf = (req: Request): string => String(req.params.staffId);

export class StaffManagementController {
    public static list = async (_req: Request, res: Response): Promise<void> => {
        const members = await staffManagementService.list();
        ApiResponse.ok(
            res,
            members.map(({ staff, lastActiveAt }) => toMember(staff, lastActiveAt)),
        );
    };

    public static permissionMatrix = (_req: Request, res: Response): void => {
        ApiResponse.ok(res, {
            editable: false,
            roles: staff_roles,
            permissions: staff_permissions,
            matrix: role_permissions,
        });
    };

    public static listAudit = async (req: Request, res: Response): Promise<void> => {
        const query = auditQuerySchema.parse(req.query);
        const page = await staffAuditService.list(query);
        ApiResponse.ok(res, page.items, {
            meta: { limit: query.limit, hasNext: page.hasNext, cursor: page.cursor },
        });
    };

    public static changeRole = async (req: Request, res: Response): Promise<void> => {
        const { role } = changeRoleSchema.parse(req.body);
        const staff = await staffManagementService.changeRole(actorOf(req), staffIdOf(req), role);
        ApiResponse.ok(res, toMember(staff), { message: "Role updated" });
    };

    public static suspend = async (req: Request, res: Response): Promise<void> => {
        const staff = await staffManagementService.suspend(actorOf(req), staffIdOf(req));
        ApiResponse.ok(res, toMember(staff), { message: "Account suspended" });
    };

    public static resetTwoFactor = async (req: Request, res: Response): Promise<void> => {
        const staff = await staffManagementService.resetTwoFactor(actorOf(req), staffIdOf(req));
        ApiResponse.ok(res, toMember(staff), { message: "Two-factor authentication reset" });
    };

    public static reactivate = async (req: Request, res: Response): Promise<void> => {
        const staff = await staffManagementService.reactivate(actorOf(req), staffIdOf(req));
        ApiResponse.ok(res, toMember(staff), { message: "Account reactivated" });
    };

    public static listSessions = async (req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await staffManagementService.listSessions(actorOf(req)));
    };

    public static revokeSession = async (req: Request, res: Response): Promise<void> => {
        await staffManagementService.revokeSession(actorOf(req), String(req.params.sessionId));
        ApiResponse.noContent(res);
    };

    public static updatePreferences = async (req: Request, res: Response): Promise<void> => {
        const { sessionIdleMinutes } = preferencesSchema.parse(req.body);
        await staffManagementService.setOwnIdleTimeout(actorOf(req), sessionIdleMinutes);
        ApiResponse.ok(res, { sessionIdleMinutes }, { message: "Preferences updated" });
    };
}
