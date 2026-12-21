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
import { PayoutModel } from "@modules/money/models/payout.model.js";
import { revenueService, type RevenueService } from "@modules/money/services/revenue.service.js";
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
 * A KPI is `available` only when its authoritative source exists: reviews and vetting (M5/M8),
 * marketplace projects (M10), consultations (M9), and the ledger/funds collections for money.
 * Money figures are sums of posted ledger lines or stored fund releases, never estimates:
 *
 * - revenue: signed sum of revenue_* ledger accounts posted in the selected period.
 * - releasedToAgencies: gross `release.agencyMinor` on funds settled in the selected period.
 * - clientMoneyHeld: current `client_held` ledger liability balance.
 * - payoutsWaiting: current count of payouts in `review`.
 *
 * Each live metric is computed only for a viewer whose role could open the underlying screen, so
 * the dashboard cannot become a side door around a permission. A metric without an approved
 * definition or an authorised viewer stays `pending` with a truthful reason; never a fake zero.
 */
export class OverviewService {
    constructor(
        private readonly reviews: ReviewService = reviewService,
        private readonly revenue: RevenueService = revenueService,
    ) {}

    public async get(staff: AuthenticatedStaff, period: OverviewPeriod): Promise<OverviewResponse> {
        const mayReview = hasPermission(staff.role, "review");
        const mayVet = hasPermission(staff.role, "vet");
        const mayModerate = hasPermission(staff.role, "moderate");
        const mayCrm = hasPermission(staff.role, "crm");
        const maySeeMoney = hasPermission(staff.role, "revenue");
        const now = new Date();
        const since = new Date(now.getTime() - period * 86_400_000);

        const [
            reviewCounts,
            oldest,
            agenciesToVet,
            activeProjects,
            consultationsToday,
            revenueMinor,
            releasedMinor,
            heldMinor,
            payoutsWaiting,
        ] = await Promise.all([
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
            maySeeMoney ? this.revenue.revenueMinor(since, now) : null,
            maySeeMoney ? this.revenue.releasedToAgenciesMinor(since, now) : null,
            maySeeMoney ? this.revenue.clientMoneyHeldMinor(now) : null,
            maySeeMoney ? PayoutModel.countDocuments({ status: "review" }).exec() : null,
        ]);

        const canSeeFunnels = mayModerate && mayCrm;
        const [clientRows, agencyRows] = canSeeFunnels
            ? await Promise.all([this.clientFunnel(since), this.agencyFunnel(since)])
            : [null, null];

        const noReview = pending("M5", "Your role cannot open the review queue.");
        const noMoney = pending("M14", "Your role cannot open the money screens.");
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
                revenue: revenueMinor === null ? noMoney : available(revenueMinor),
                releasedToAgencies: releasedMinor === null ? noMoney : available(releasedMinor),
                activeProjects: activeProjects === null ? noModerate : available(activeProjects),
                clientMoneyHeld: heldMinor === null ? noMoney : available(heldMinor),
                payoutsWaiting: payoutsWaiting === null ? noMoney : available(payoutsWaiting),
                openReviews: reviewCounts ? available(reviewCounts.counts.open) : noReview,
                assignedToMe: reviewCounts ? available(reviewCounts.counts.mine) : noReview,
                medianTurnaround: pending(
                    "RQ-13",
                    "A review turnaround target and SLA clock are not set yet, so median turnaround is not reported.",
                ),
                // RQ-13: `slaDueAt` is nullable and no rule assigns it, so "at risk" has no definition yet.
                slaAtRisk: pending(
                    "RQ-13",
                    "Review due dates are not set yet, so SLA risk cannot be measured.",
                ),
                consultationsToday:
                    consultationsToday === null ? noCrm : available(consultationsToday),
                agenciesToVet:
                    agenciesToVet === null
                        ? pending("M8", "Your role cannot open the vetting queue.")
                        : available(agenciesToVet),
                estimateAccuracy: pending(
                    "N-CAL-02",
                    "Calibration starts after delivered projects record actual hours.",
                ),
            },
            sections: {
                keyMetric: pending(
                    "Product",
                    "Needs an approved definition of the quotation-to-funded-milestone rate.",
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
                targets: pending("Product", "No platform targets have been approved yet."),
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
