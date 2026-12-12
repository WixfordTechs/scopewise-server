import { z } from "zod";
import { staff_roles } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { passwordPolicyIssues } from "@modules/staff-auth/services/password.service.js";

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const token = z.string().trim().min(20).max(200);

const newPassword = z.object({
    password: z.string().max(128),
    confirmPassword: z.string().max(128),
});

const withPasswordRules = <T extends z.ZodType<{ password: string; confirmPassword: string }>>(
    schema: T,
) =>
    schema.superRefine((value, ctx) => {
        for (const message of passwordPolicyIssues(value.password)) {
            ctx.addIssue({ code: "custom", path: ["password"], message });
        }
        if (value.password !== value.confirmPassword) {
            ctx.addIssue({
                code: "custom",
                path: ["confirmPassword"],
                message: "Passwords do not match.",
            });
        }
    });

export const inviteStaffSchema = z.object({ email, role: z.enum(staff_roles) });

export const inspectInvitationSchema = z.object({ token });

export const acceptInvitationSchema = withPasswordRules(
    newPassword.extend({ token, name: z.string().trim().min(2).max(120) }),
);

export const forgotPasswordSchema = z.object({ email });

export const resetPasswordSchema = withPasswordRules(newPassword.extend({ token }));
