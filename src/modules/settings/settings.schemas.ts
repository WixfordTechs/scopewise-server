import { z } from "zod";

/**
 * Platform-settings read contract (M4-T06).
 *
 * Every section stays `pending` in this phase: the decisions that would make
 * a value editable are still open, and no settings collection exists. Each
 * pending section names the decision or milestone that owns it, so a value
 * that is not approved can never be mistaken for a live platform setting.
 */

export const settings_section_keys = [
    "legal",
    "privacy",
    "templates",
    "fx",
    "tenants",
    "service",
] as const;
export type SettingsSectionKey = (typeof settings_section_keys)[number];

const pendingSection = z.object({
    /** pending = waiting on a decision; live = editable here; readonly = shown, not editable; closed = intentionally not a setting. */
    status: z.enum(["pending", "live", "readonly", "closed"]),
    milestone: z.string(),
    decision: z.string(),
    reason: z.string(),
});

export const settingsSectionSchema = pendingSection;

export const settingsResponseSchema = z.object({
    viewer: z.object({
        id: z.string(),
        name: z.string().nullable(),
        role: z.string(),
    }),
    generatedAt: z.iso.datetime(),
    sections: z.record(z.enum(settings_section_keys), settingsSectionSchema),
});

export type SettingsResponse = z.infer<typeof settingsResponseSchema>;
export type SettingsSection = z.infer<typeof settingsSectionSchema>;
