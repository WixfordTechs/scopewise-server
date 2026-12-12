import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import type { StaffDoc } from "@modules/staff-auth/models/staff.model.js";
import { role_permissions } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { staffAuthService } from "@modules/staff-auth/services/staff-auth.service.js";
import { staffInvitationService } from "@modules/staff-auth/services/staff-invitation.service.js";
import { staffPasswordResetService } from "@modules/staff-auth/services/staff-password-reset.service.js";
import { staffTwoFactorService } from "@modules/staff-auth/services/staff-two-factor.service.js";
import {
    loginSchema,
    twoFactorCodeSchema,
    twoFactorStartSchema,
} from "@modules/staff-auth/validations/staff-auth.validation.js";
import {
    acceptInvitationSchema,
    forgotPasswordSchema,
    inspectInvitationSchema,
    inviteStaffSchema,
    resetPasswordSchema,
} from "@modules/staff-auth/validations/staff-token.validation.js";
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

const toInvitation = (result: { staff: StaffDoc; emailDelivered: boolean }) => ({
    id: result.staff._id.toString(),
    email: result.staff.email,
    role: result.staff.role,
    status: result.staff.status,
    emailDelivered: result.emailDelivered,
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

        if (result.status === "two_factor_required") {
            ApiResponse.ok(
                res,
                {
                    twoFactorRequired: true,
                    mode: result.mode,
                    challengeToken: result.challengeToken,
                },
                { message: "Second step required" },
            );
            return;
        }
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

    public static twoFactorStart = async (req: Request, res: Response): Promise<void> => {
        const { challengeToken } = twoFactorStartSchema.parse(req.body);
        ApiResponse.ok(res, await staffTwoFactorService.startEnrollment(challengeToken));
    };

    public static twoFactorConfirm = async (req: Request, res: Response): Promise<void> => {
        const input = twoFactorCodeSchema.parse(req.body);
        const client = req.staffClient ?? { ip: req.ip ?? "unknown" };
        const result = await staffTwoFactorService.confirmEnrollment(input, client);
        ApiResponse.ok(
            res,
            {
                token: result.token,
                sessionExpiresAt: result.sessionExpiresAt,
                staff: { ...toProfile(result.staff), twoFactorEnabled: true },
                recoveryCodes: result.recoveryCodes ?? [],
            },
            { message: "Two-factor authentication enabled" },
        );
    };

    public static twoFactorVerify = async (req: Request, res: Response): Promise<void> => {
        const input = twoFactorCodeSchema.parse(req.body);
        const client = req.staffClient ?? { ip: req.ip ?? "unknown" };
        const result = await staffTwoFactorService.verify(input, client);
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
        const staff = currentStaff(req);
        await staffAuthService.logout(staff.id, staff.sessionId);
        ApiResponse.noContent(res);
    };

    public static logoutAll = async (req: Request, res: Response): Promise<void> => {
        await staffAuthService.logoutAll(currentStaff(req).id);
        ApiResponse.noContent(res);
    };

    public static invite = async (req: Request, res: Response): Promise<void> => {
        const actor = currentStaff(req);
        const input = inviteStaffSchema.parse(req.body);
        const result = await staffInvitationService.invite(input, actor);

        ApiResponse.created(res, toInvitation(result), "Invitation created");
    };

    public static resendInvitation = async (req: Request, res: Response): Promise<void> => {
        const actor = currentStaff(req);
        const result = await staffInvitationService.resend(String(req.params.staffId), actor);

        ApiResponse.ok(res, toInvitation(result), { message: "Invitation resent" });
    };

    public static inspectInvitation = async (req: Request, res: Response): Promise<void> => {
        const { token } = inspectInvitationSchema.parse(req.body);
        ApiResponse.ok(res, await staffInvitationService.inspect(token));
    };

    public static acceptInvitation = async (req: Request, res: Response): Promise<void> => {
        const { token, name, password } = acceptInvitationSchema.parse(req.body);
        const { email } = await staffInvitationService.accept({ token, name, password });

        ApiResponse.ok(res, { email }, { message: "Invitation accepted. You can sign in now." });
    };

    public static forgotPassword = async (req: Request, res: Response): Promise<void> => {
        const { email } = forgotPasswordSchema.parse(req.body);
        await staffPasswordResetService.request(email);

        ApiResponse.ok(res, null, {
            statusCode: 202,
            message: "If that email belongs to a staff account, a reset link is on its way.",
        });
    };

    public static resetPassword = async (req: Request, res: Response): Promise<void> => {
        const { token, password } = resetPasswordSchema.parse(req.body);
        await staffPasswordResetService.reset({ token, password });

        ApiResponse.ok(res, null, { message: "Password updated. Sign in with your new password." });
    };
}
