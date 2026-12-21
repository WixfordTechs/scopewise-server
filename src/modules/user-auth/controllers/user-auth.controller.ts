import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { assertCaptcha } from "@shared/security/captcha.js";
import { userGoogleAuthService } from "@modules/user-auth/services/user-google-auth.service.js";
import { userPasswordService } from "@modules/user-auth/services/user-password.service.js";
import { userSessionService } from "@modules/user-auth/services/user-session.service.js";
import { userProfileService } from "@modules/user-auth/services/user-profile.service.js";
import { userDataService } from "@modules/user-auth/services/user-data.service.js";
import { userAuthService } from "@modules/user-auth/services/user-auth.service.js";
import type {
    AuthenticatedUser,
    UserClientInfo,
} from "@modules/user-auth/types/user-auth.types.js";
import {
    changePasswordSchema,
    deleteAccountSchema,
    exportDownloadSchema,
    forgotPasswordSchema,
    googleSignInSchema,
    loginSchema,
    resetPasswordSchema,
    resendCodeSchema,
    signUpSchema,
    updateProfileSchema,
    verifyEmailSchema,
} from "@modules/user-auth/validations/user-auth.validation.js";

const clientOf = (req: Request): UserClientInfo =>
    req.customerClient ?? { ip: req.ip ?? "unknown" };

const currentUser = (req: Request): AuthenticatedUser => {
    if (!req.customer) throw new UnauthorizedError("Authentication required");
    return req.customer;
};

const accepted = (res: Response, message: string): Response =>
    ApiResponse.ok(res, null, { statusCode: 202, message });

export class UserAuthController {
    public static signUp = async (req: Request, res: Response): Promise<void> => {
        const { captchaToken, ...input } = signUpSchema.parse(req.body);
        await assertCaptcha(captchaToken, clientOf(req).ip, { action: "signup" });
        await userAuthService.signUp(input);
        accepted(res, "If this email can be registered, a verification code is on its way.");
    };

    public static resendCode = async (req: Request, res: Response): Promise<void> => {
        const { email, captchaToken } = resendCodeSchema.parse(req.body);
        await assertCaptcha(captchaToken, clientOf(req).ip, { action: "resend" });
        await userAuthService.resendCode(email);
        accepted(res, "If that email is waiting for verification, a new code is on its way.");
    };

    public static verifyEmail = async (req: Request, res: Response): Promise<void> => {
        const input = verifyEmailSchema.parse(req.body);
        ApiResponse.ok(res, await userAuthService.verifyEmail(input, clientOf(req)), {
            message: "Email verified",
        });
    };

    public static login = async (req: Request, res: Response): Promise<void> => {
        const input = loginSchema.parse(req.body);
        ApiResponse.ok(res, await userAuthService.login(input, clientOf(req)), {
            message: "Signed in",
        });
    };

    public static google = async (req: Request, res: Response): Promise<void> => {
        const input = googleSignInSchema.parse(req.body);
        ApiResponse.ok(res, await userGoogleAuthService.signIn(input, clientOf(req)), {
            message: "Signed in",
        });
    };

    public static me = (req: Request, res: Response): void => {
        const user = currentUser(req);
        ApiResponse.ok(res, {
            id: user.id,
            email: user.email,
            name: user.name,
            roles: user.roles,
            persistent: user.persistent,
            sessionExpiresAt: user.sessionExpiresAt,
            idleExpiresAt: user.idleExpiresAt,
        });
    };

    public static profile = async (req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await userProfileService.get(currentUser(req).id));
    };

    public static updateProfile = async (req: Request, res: Response): Promise<void> => {
        const input = updateProfileSchema.parse(req.body);
        ApiResponse.ok(res, await userProfileService.update(currentUser(req).id, input), {
            message: "Profile updated",
        });
    };

    public static requestDeletion = async (req: Request, res: Response): Promise<void> => {
        const proof = deleteAccountSchema.parse(req.body);
        ApiResponse.ok(res, await userDataService.requestDeletion(currentUser(req), proof), {
            message:
                "Your account will be deleted after the waiting period. Signing in cancels it.",
        });
    };

    public static cancelDeletion = async (req: Request, res: Response): Promise<void> => {
        await userDataService.cancelDeletion(currentUser(req).id);
        ApiResponse.noContent(res);
    };

    public static requestExport = async (req: Request, res: Response): Promise<void> => {
        await userDataService.requestExport(currentUser(req));
        accepted(res, "If your account can be exported, a download link is on its way.");
    };

    public static downloadExport = async (req: Request, res: Response): Promise<void> => {
        const { token } = exportDownloadSchema.parse(req.body);
        ApiResponse.ok(res, await userDataService.download(currentUser(req), token));
    };

    public static logout = async (req: Request, res: Response): Promise<void> => {
        const user = currentUser(req);
        await userAuthService.logout(user.id, user.sessionId);
        ApiResponse.noContent(res);
    };

    public static logoutAll = async (req: Request, res: Response): Promise<void> => {
        await userAuthService.logoutAll(currentUser(req).id);
        ApiResponse.noContent(res);
    };

    public static forgotPassword = async (req: Request, res: Response): Promise<void> => {
        const { email, captchaToken } = forgotPasswordSchema.parse(req.body);
        await assertCaptcha(captchaToken, clientOf(req).ip, { action: "forgot" });
        await userPasswordService.requestReset(email);
        accepted(res, "If that email has an account, a reset link is on its way.");
    };

    public static resetPassword = async (req: Request, res: Response): Promise<void> => {
        await userPasswordService.reset(resetPasswordSchema.parse(req.body));
        ApiResponse.ok(res, null, { message: "Password updated. Sign in with your new password." });
    };

    public static changePassword = async (req: Request, res: Response): Promise<void> => {
        await userPasswordService.change(currentUser(req), changePasswordSchema.parse(req.body));
        ApiResponse.ok(res, null, { message: "Password updated. Other devices were signed out." });
    };

    public static listSessions = async (req: Request, res: Response): Promise<void> => {
        const user = currentUser(req);
        ApiResponse.ok(res, await userSessionService.listForUser(user.id, user.sessionId));
    };

    public static revokeSession = async (req: Request, res: Response): Promise<void> => {
        await userAuthService.revokeSession(currentUser(req).id, String(req.params.sessionId));
        ApiResponse.noContent(res);
    };
}
