import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { hasPermission } from "@modules/staff-auth/constants/staff-auth.constants.js";
import type { OverviewPeriod, OverviewResponse } from "@modules/overview/overview.schemas.js";
import { reviewService, type ReviewService } from "@modules/review/services/review.service.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";

type Metric = OverviewResponse["metrics"][keyof OverviewResponse["metrics"]];

const pending = (milestone: string, reason: string) => ({
    status: "pending" as const,
    milestone,
    reason,
});

const available = (value: number): Metric => ({ status: "available", value });

/** How many oldest open reviews the analyst dashboard lists. */
export const oldest_reviews_limit = 5;

/**
 * Overview dashboard (M4-T03).
 *
 * A KPI is `available` only when it is counted from a collection that exists today: the Review
 * Queue (M5) and the vetting queue (M8). Everything that depends on projects, the ledger,
 * consultations or delivery data stays `pending` with its owning milestone, because returning a
 * number there would fabricate a business KPI.
 *
 * The counts are current state ("open now"), not period totals, so they do not vary with the
 * `period` filter; the period is echoed for the period-bound KPIs that arrive with M10/M14.
 * Each live metric is computed only for a viewer whose role could open the underlying screen, so
 * the dashboard cannot become a side door around a permission.
 */
export class OverviewService {
    constructor(private readonly reviews: ReviewService = reviewService) {}

    public async get(staff: AuthenticatedStaff, period: OverviewPeriod): Promise<OverviewResponse> {
        const mayReview = hasPermission(staff.role, "review");
        const mayVet = hasPermission(staff.role, "vet");

        const [reviewCounts, oldest, agenciesToVet] = await Promise.all([
            mayReview ? this.reviews.summary(staff) : null,
            mayReview
                ? this.reviews.list(staff, {
                      status: "open",
                      order: "asc",
                      limit: oldest_reviews_limit,
                  })
                : null,
            mayVet
                ? VerificationApplicationModel.countDocuments({
                      status: { $in: ["new", "review"] },
                  }).exec()
                : null,
        ]);

        const noReview = pending("M5", "Your role cannot open the review queue.");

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
                openReviews: reviewCounts ? available(reviewCounts.counts.open) : noReview,
                assignedToMe: reviewCounts ? available(reviewCounts.counts.mine) : noReview,
                // RQ-13: `slaDueAt` is nullable and no rule assigns it, so "at risk" has no definition yet.
                slaAtRisk: pending(
                    "M9",
                    "No rule assigns review due dates yet (RQ-13), so there is nothing to measure against.",
                ),
                consultationsToday: pending("M9", "The consultations module does not exist yet."),
                agenciesToVet:
                    agenciesToVet === null
                        ? pending("M8", "Your role cannot open the vetting queue.")
                        : available(agenciesToVet),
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
                oldestReviews: oldest
                    ? { status: "available", items: oldest.items }
                    : pending("M5", "Your role cannot open the review queue."),
            },
        };
    }
}

export const overviewService = new OverviewService();
