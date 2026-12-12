import { z } from "zod";
import {
    idle_timeout_options_minutes,
    staff_roles,
} from "@modules/staff-auth/constants/staff-auth.constants.js";

export const changeRoleSchema = z.object({ role: z.enum(staff_roles) });

export const preferencesSchema = z.object({
    sessionIdleMinutes: z.literal([...idle_timeout_options_minutes], {
        error: "Choose 30 minutes, 1 hour, 8 hours or 12 hours.",
    }),
});
