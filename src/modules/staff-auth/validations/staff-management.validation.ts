import { z } from "zod";
import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import {
    idle_timeout_options_minutes,
    staff_roles,
} from "@modules/staff-auth/constants/staff-auth.constants.js";

// The OpenAPI literal transformer only understands a single literal value, so the
// multi-value Zod literal is paired with explicit enum metadata for the generator.
extendZodWithOpenApi(z);

export const changeRoleSchema = z.object({ role: z.enum(staff_roles) });

export const sessionIdleMinutesSchema = z
    .literal([...idle_timeout_options_minutes], {
        error: "Choose 30 minutes, 1 hour, 8 hours or 12 hours.",
    })
    .openapi({ type: "number", enum: [...idle_timeout_options_minutes] });

export const preferencesSchema = z.object({
    sessionIdleMinutes: sessionIdleMinutesSchema,
});
