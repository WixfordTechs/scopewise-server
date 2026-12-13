import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import type { OverviewPeriod, OverviewResponse } from "@modules/overview/overview.schemas.js";

const pending = (milestone: string, reason: string) => ({
    status: "pending" as const,
    milestone,
    reason,
});

/**
 * M4-T03 skeleton: viewer, period and explicit placeholders only.
 *
 * No review, project, ledger or estimate collection exists yet, so returning a
 * number here would fabricate a business KPI. Each placeholder names the
 * milestone that owns the real value.
 */
export class OverviewService {
    public get(staff: AuthenticatedStaff, period: OverviewPeriod): OverviewResponse {
        return {
            viewer: {
                id: staff.id,
                name: staff.name ?? null,
                role: staff.role,
            },
            period,
            variant: staff.role === "analyst" ? "analyst" : "admin",
            generatedAt: new Date().toISOString(),
            metrics: {
                revenue: pending("M14", "The financial ledger does not exist yet."),
                releasedToAgencies: pending("M14", "The financial ledger does not exist yet."),
                activeProjects: pending("M10", "The project module does not exist yet."),
                clientMoneyHeld: pending("M14", "The financial ledger does not exist yet."),
                payoutsWaiting: pending("M14", "The payout module does not exist yet."),
                openReviews: pending("M5", "The review queue does not exist yet."),
                assignedToMe: pending("M5", "The review queue does not exist yet."),
                slaAtRisk: pending("M5", "The review queue does not exist yet."),
                consultationsToday: pending("M9", "The consultations module does not exist yet."),
                agenciesToVet: pending("M8", "The vetting module does not exist yet."),
                estimateAccuracy: pending("M9", "Delivered-project data does not exist yet."),
            },
            sections: {
                keyMetric: pending(
                    "M9–M14",
                    "Needs estimation, projects and payments to be implemented.",
                ),
                clientFunnel: pending("M9–M14", "Needs the full client journey to be implemented."),
                agencyFunnel: pending("M8–M11", "Needs vetting and bids to be implemented."),
                targets: pending("M9", "Target metrics need later domain data."),
                oldestReviews: pending("M5", "The review queue does not exist yet."),
            },
        };
    }
}

export const overviewService = new OverviewService();
