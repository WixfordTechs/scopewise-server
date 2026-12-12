import { z } from "zod";
import { passwordPolicyIssues, password_max_length } from "@shared/security/password.service.js";
import {
    user_roles,
    verification_code_length,
} from "@modules/user-auth/constants/user-auth.constants.js";

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const captchaToken = z.string().max(2048).optional();

const newPassword = z
    .string()
    .max(password_max_length)
    .superRefine((value, ctx) => {
        for (const message of passwordPolicyIssues(value)) {
            ctx.addIssue({ code: "custom", message });
        }
    });

export const signUpSchema = z.object({
    email,
    name: z.string().trim().min(2).max(120),
    password: newPassword,
    role: z.enum(user_roles),
    acceptTerms: z.literal(true, { error: "Accept the Terms and Privacy notice to continue." }),
    captchaToken,
});

export const verifyEmailSchema = z.object({
    email,
    code: z
        .string()
        .trim()
        .regex(new RegExp(`^\\d{${verification_code_length}}$`), "Enter the 6-digit code."),
    remember: z.boolean().default(false),
});

export const resendCodeSchema = z.object({ email, captchaToken });

export const loginSchema = z.object({
    email,
    password: z.string().min(1).max(password_max_length),
    remember: z.boolean().default(false),
});

export type SignUpInput = z.infer<typeof signUpSchema>;
export type VerifyEmailInput = z.infer<typeof verifyEmailSchema>;
export type LoginInput = z.infer<typeof loginSchema>;

export const googleSignInSchema = z.object({
    idToken: z.string().min(20).max(4096),
    remember: z.boolean().default(false),
    role: z.enum(user_roles).optional(),
    acceptTerms: z.boolean().optional(),
    name: z.string().trim().min(2).max(120).optional(),
});

export const forgotPasswordSchema = z.object({ email, captchaToken });

export const resetPasswordSchema = z.object({
    token: z.string().trim().min(20).max(200),
    password: newPassword,
});

export const changePasswordSchema = z.object({
    currentPassword: z.string().min(1).max(password_max_length),
    newPassword,
});
