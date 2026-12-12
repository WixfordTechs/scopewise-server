import { z } from "zod";
import { password_max_length } from "@shared/security/password.service.js";

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());

export const loginSchema = z.object({
    email,
    password: z.string().min(1).max(password_max_length),
});

export type LoginInput = z.infer<typeof loginSchema>;

const challengeToken = z.string().min(20).max(200);

export const twoFactorStartSchema = z.object({ challengeToken });

export const twoFactorCodeSchema = z.object({
    challengeToken,
    code: z.string().trim().min(6).max(32),
});
