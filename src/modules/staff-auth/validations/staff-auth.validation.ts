import { z } from "zod";
import { password_max_length } from "@modules/staff-auth/services/password.service.js";

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());

export const loginSchema = z.object({
    email,
    password: z.string().min(1).max(password_max_length),
});

export type LoginInput = z.infer<typeof loginSchema>;
