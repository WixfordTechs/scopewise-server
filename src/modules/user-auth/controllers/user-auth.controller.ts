import type { Request, Response } from "express";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { assertCaptcha } from "@shared/security/captcha.js";
import { userAuthService } from "@modules/user-auth/services/user-auth.service.js";
import type {
    AuthenticatedUser,
    UserClientInfo,
} from "@modules/user-auth/types/user-auth.types.js";
import {
    loginSchema,
    resendCodeSchema,
    signUpSchema,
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
        await assertCaptcha(captchaToken, clientOf(req).ip);
        await userAuthService.signUp(input);
        accepted(res, "If this email can be registered, a verification code is on its way.");
    };

    public static resendCode = async (req: Request, res: Response): Promise<void> => {
        const { email, captchaToken } = resendCodeSchema.parse(req.body);
        await assertCaptcha(captchaToken, clientOf(req).ip);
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

    public static logout = async (req: Request, res: Response): Promise<void> => {
        const user = currentUser(req);
        await userAuthService.logout(user.id, user.sessionId);
        ApiResponse.noContent(res);
    };

    public static logoutAll = async (req: Request, res: Response): Promise<void> => {
        await userAuthService.logoutAll(currentUser(req).id);
        ApiResponse.noContent(res);
    };
}
