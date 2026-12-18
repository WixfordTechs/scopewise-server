import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { hasPermission } from "@modules/staff-auth/constants/staff-auth.constants.js";
import type { OverviewPeriod, OverviewResponse } from "@modules/overview/overview.schemas.js";
import { reviewService, type ReviewService } from "@modules/review/services/review.service.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { CrmLeadModel } from "@modules/crm/models/crm-lead.model.js";
import { ConsultationModel } from "@modules/crm/models/consultation.model.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { ScopePackModel } from "@modules/scope/models/scope-pack.model.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { calendarService } from "@modules/calendar/services/calendar.service.js";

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
 * A KPI is `available` only when it is counted from a collection that exists today: reviews and
 * vetting (M5/M8), marketplace projects (M10) and consultations (M9) for the roles that may open
 * those screens. Money KPIs stay `pending` with M14 until payments are live (R6), because a zero
 * there would read as a measured fact rather than "not enabled yet".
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
        const mayModerate = hasPermission(staff.role, "moderate");
        const mayCrm = hasPermission(staff.role, "crm");
        const now = new Date();
        const since = new Date(now.getTime() - period * 86_400_000);

        const [reviewCounts, oldest, agenciesToVet, activeProjects, consultationsToday] =
            await Promise.all([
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
                mayModerate
                    ? ProjectModel.countDocuments({
                          status: "published",
                          agencyId: { $ne: null },
                      }).exec()
                    : null,
                mayCrm ? this.consultationsToday(now) : null,
            ]);

        const canSeeFunnels = mayModerate && mayCrm;
        const [clientRows, agencyRows] = canSeeFunnels
            ? await Promise.all([this.clientFunnel(since), this.agencyFunnel(since)])
            : [null, null];

        const noReview = pending("M5", "Your role cannot open the review queue.");
        const money = pending(
            "M14",
            "Revenue is reported once payment collection is live (R6, payment provider pending).",
        );
        const noModerate = pending("M10", "Your role cannot open the marketplace board.");
        const noCrm = pending("M9", "Your role cannot open consultations.");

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
                // Money stays pending until payments are live (R6); a zero would look like a measured fact.
                revenue: money,
                releasedToAgencies: pending(
                    "M14",
                    "Released amounts are reported once payments are live (R6, payment provider pending).",
                ),
                activeProjects: activeProjects === null ? noModerate : available(activeProjects),
                clientMoneyHeld: pending(
                    "M14",
                    "Held client money is reported once payments are live (R6, payment provider pending).",
                ),
                payoutsWaiting: pending(
                    "M14",
                    "Payouts are enabled once payments are live (R6, payment provider pending).",
                ),
                openReviews: reviewCounts ? available(reviewCounts.counts.open) : noReview,
                assignedToMe: reviewCounts ? available(reviewCounts.counts.mine) : noReview,
                // RQ-13: `slaDueAt` is nullable and no rule assigns it, so "at risk" has no definition yet.
                slaAtRisk: pending(
                    "M9",
                    "No rule assigns review due dates yet (RQ-13), so there is nothing to measure against.",
                ),
                consultationsToday:
                    consultationsToday === null ? noCrm : available(consultationsToday),
                agenciesToVet:
                    agenciesToVet === null
                        ? pending("M8", "Your role cannot open the vetting queue.")
                        : available(agenciesToVet),
                estimateAccuracy: pending(
                    "M9",
                    "Calibration is deferred until delivered projects give actual hours (N-CAL-02).",
                ),
            },
            sections: {
                keyMetric: pending(
                    "M14",
                    "Needs funded milestones from live payments (R6, payment provider pending).",
                ),
                clientFunnel:
                    clientRows === null
                        ? pending(
                              "M9–M14",
                              "Your role cannot open the CRM and marketplace screens.",
                          )
                        : { status: "available", rows: clientRows },
                agencyFunnel:
                    agencyRows === null
                        ? pending("M8–M11", "Your role cannot open the moderation board.")
                        : { status: "available", rows: agencyRows },
                targets: pending("M9", "Target metrics need later domain data."),
                oldestReviews: oldest
                    ? { status: "available", items: oldest.items }
                    : pending("M5", "Your role cannot open the review queue."),
            },
        };
    }

    /** Consultations whose start falls on today's local date in the business calendar. */
    private async consultationsToday(now: Date): Promise<number> {
        const calendar = await calendarService.current();
        const day = new Intl.DateTimeFormat("en-CA", {
            timeZone: calendar.timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
        });
        const today = day.format(now);
        const window_start = new Date(now.getTime() - 48 * 3_600_000);
        const window_end = new Date(now.getTime() + 48 * 3_600_000);
        const rows = await ConsultationModel.find({
            startsAt: { $gte: window_start, $lte: window_end },
        })
            .select({ startsAt: 1 })
            .lean()
            .exec();
        return rows.filter((row) => day.format(row.startsAt) === today).length;
    }

    /** R7-01: count of records in each client funnel stage created/occurred in the selected period. */
    private async clientFunnel(since: Date) {
        const [leads, briefs, packs, published, hired, firstFund] = await Promise.all([
            CrmLeadModel.countDocuments({ kind: "client", createdAt: { $gte: since } }).exec(),
            BriefModel.countDocuments({ createdAt: { $gte: since } }).exec(),
            ScopePackModel.countDocuments({ status: "locked", createdAt: { $gte: since } }).exec(),
            ProjectModel.countDocuments({
                status: { $ne: "draft" },
                postedAt: { $gte: since },
            }).exec(),
            ProjectModel.countDocuments({ hiredAt: { $gte: since } }).exec(),
            FundModel.countDocuments({ fundedAt: { $gte: since } }).exec(),
        ]);
        return [
            { label: "Leads", count: leads },
            { label: "Briefs", count: briefs },
            { label: "Locked scopes", count: packs },
            { label: "Published projects", count: published },
            { label: "Hired", count: hired },
            { label: "First funded milestone", count: firstFund },
        ];
    }

    /** R7-01: the agency funnel: vetting through bids to hired work. */
    private async agencyFunnel(since: Date) {
        const [applications, verified, bids, shortlisted, won] = await Promise.all([
            VerificationApplicationModel.countDocuments({ createdAt: { $gte: since } }).exec(),
            VerificationApplicationModel.countDocuments({
                status: "verified",
                createdAt: { $gte: since },
            }).exec(),
            BidModel.countDocuments({ createdAt: { $gte: since } }).exec(),
            BidModel.countDocuments({
                status: "shortlisted",
                createdAt: { $gte: since },
            }).exec(),
            BidModel.countDocuments({ status: "won", createdAt: { $gte: since } }).exec(),
        ]);
        return [
            { label: "Applications", count: applications },
            { label: "Verified", count: verified },
            { label: "Bids placed", count: bids },
            { label: "Shortlisted", count: shortlisted },
            { label: "Won", count: won },
        ];
    }
}

export const overviewService = new OverviewService();
