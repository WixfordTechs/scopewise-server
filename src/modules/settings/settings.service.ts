import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { registered_mail_event_types } from "@modules/notifications/mail-event-types.js";
import type { SettingsResponse, SettingsSection } from "@modules/settings/settings.schemas.js";

const section = (
    status: SettingsSection["status"],
    milestone: string,
    decision: string,
    reason: string,
): SettingsSection => ({ status, milestone, decision, reason });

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
                legal: section(
                    "live",
                    "M4-T06",
                    "X-POL-01",
                    "Edit a draft and publish it here. Nothing is shown to the public until an admin publishes it, and the text is never written by engineering.",
                ),
                privacy: section(
                    "readonly",
                    "M16",
                    "DS-11",
                    "Customer accounts are erased by the live erasure job. Projects, messages and files have no deletion rules yet, so nothing is configurable here.",
                ),
                templates: section(
                    "readonly",
                    "M2-T07",
                    "X-NOT-01",
                    `Notification text is written in code, not edited here. Registered event types: ${registered_mail_event_types.join(", ")}.`,
                ),
                fx: section(
                    "closed",
                    "M14",
                    "N-FIN-03",
                    "The platform is BDT only. No exchange rate is stored, so there is nothing to edit.",
                ),
                tenants: section(
                    "closed",
                    "M4-T06",
                    "SA-19",
                    "There is no tenant model and staff access is staff-wide. The platform business calendar is live under Business hours.",
                ),
                service: section(
                    "readonly",
                    "M9",
                    "RQ-13",
                    "No service-level target is set (deferred by decision RQ-13). No deadline or client promise is made from here.",
                ),
            },
        };
    }
}

export const settingsService = new SettingsService();
