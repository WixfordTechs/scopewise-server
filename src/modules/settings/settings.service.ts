import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import type { SettingsResponse, SettingsSection } from "@modules/settings/settings.schemas.js";

const pending = (milestone: string, decision: string, reason: string): SettingsSection => ({
    status: "pending",
    milestone,
    decision,
    reason,
});

/**
 * M4-T06 read surface. Platform settings are gated on approvals that do not
 * exist yet, so this returns the viewer and an explicit pending status per
 * section — never a stored or demonstration value.
 *
 * - Legal pages wait on X-POL-01 (final policy text; engineering must not
 *   publish legal copy).
 * - Privacy/deletion waits on DS-11 (records the DS decisions cannot judge
 *   yet: projects, messages, files) and the M16 deletion engine.
 * - Templates wait on NOT-08/X-NOT-01 (notification templates/channels).
 * - FX waits on N-FIN-03 (display/settlement currency and FX source); the
 *   money representation itself is approved (X-FIN-04) but no rate policy is.
 * - Tenants have no model; staff access stays staff-wide under SA-19. The one
 *   platform business calendar (M4-T10, N-CAL-01) is real and is served by
 *   `GET/PATCH /staff/settings/calendar`, not by this pending map.
 * - Service levels wait on the SLA policy (RQ-13/N-AI-01), which is open.
 */
export class SettingsService {
    public get(staff: AuthenticatedStaff): SettingsResponse {
        return {
            viewer: {
                id: staff.id,
                name: staff.name ?? null,
                role: staff.role,
            },
            generatedAt: new Date().toISOString(),
            sections: {
                legal: pending(
                    "M16",
                    "X-POL-01",
                    "Final legal text is not approved; no legal page is published from settings.",
                ),
                privacy: pending(
                    "M16",
                    "DS-11",
                    "Deletion and consent records for projects, messages and files are not decided yet.",
                ),
                templates: pending(
                    "M2-T07",
                    "NOT-08, X-NOT-01",
                    "Notification templates are not approved. The in-app bell is live (X-NOT-01) but its text is built by code, not edited here.",
                ),
                fx: pending(
                    "M14",
                    "N-FIN-03",
                    "Currency display and FX source are not approved; no exchange rate is stored or editable.",
                ),
                tenants: pending(
                    "M4-T06",
                    "SA-19",
                    "Per-tenant calendars have no approved model and staff access remains staff-wide. The platform business calendar itself is live at /settings/calendar (N-CAL-01).",
                ),
                service: pending(
                    "M9",
                    "RQ-13, N-AI-01",
                    "Service-level targets are not approved; no deadline or client promise is set here.",
                ),
            },
        };
    }
}

export const settingsService = new SettingsService();
