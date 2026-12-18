import type { Types, ClientSession } from "mongoose";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { ReviewModel } from "@modules/delivery/models/review.model.js";
import { MessageModel } from "@modules/messaging/models/message.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { CampaignModel } from "@modules/marketplace/models/sponsorship-campaign.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { RankingConfigModel } from "@modules/marketplace/models/ranking-config.model.js";
import {
    default_ranking_config,
    type BidLabel,
    type RankingConfig,
} from "@modules/marketplace/ranking.constants.js";
import { scoreFit, type FitInput, type FitResult } from "@modules/marketplace/ranking.score.js";

/** What the platform knows about one agency, gathered once for a whole list of bids. */
export interface AgencyFacts {
    readonly profile: FitInput["agency"];
    readonly teamSize: number | null;
    readonly tier: "listed" | "verified" | "proven" | null;
    readonly affiliated: boolean;
    readonly sponsored: boolean;
    readonly reviews: FitInput["reviews"];
    readonly responseHours: number | null;
}

export interface ProjectNeeds {
    readonly stack: readonly string[];
    readonly domains: readonly string[];
    readonly budgetMinor: number;
    readonly desiredWeeks: number | null;
}

const hour_ms = 3_600_000;

/**
 * Reads the facts the fit score needs and applies it. All reads go through the caller's session when there is
 * one, and every list is one query per kind, never one per agency.
 */
export class RankingService {
    public async config(session?: ClientSession): Promise<RankingConfig> {
        const row = await RankingConfigModel.findOne({ singleton: "ranking" })
            .session(session ?? null)
            .lean()
            .exec();
        if (!row) return default_ranking_config;
        return {
            version: row.version,
            weights: { ...default_ranking_config.weights, ...row.weights },
            minimumFit: row.minimumFit,
            bestMatchFrom: row.bestMatchFrom,
        };
    }

    public async facts(
        agencyIds: readonly Types.ObjectId[],
        session?: ClientSession,
    ): Promise<Map<string, AgencyFacts>> {
        const sx = session ?? null;
        const ids = [...new Map(agencyIds.map((id) => [id.toString(), id])).values()];
        const [profiles, applications, campaigns, active, reviews, replies] = await Promise.all([
            AgencyProfileModel.find({ userId: { $in: ids } })
                .session(sx)
                .lean()
                .exec(),
            VerificationApplicationModel.find({ agencyUserId: { $in: ids }, status: "verified" })
                .sort({ createdAt: -1 })
                .session(sx)
                .lean()
                .exec(),
            CampaignModel.find({ agencyId: { $in: ids }, status: "active" })
                .select({ agencyId: 1 })
                .session(sx)
                .lean()
                .exec(),
            ProjectModel.aggregate<{ _id: Types.ObjectId; n: number }>([
                {
                    $match: {
                        agencyId: { $in: ids },
                        status: { $nin: ["closed", "removed", "draft"] },
                    },
                },
                { $group: { _id: "$agencyId", n: { $sum: 1 } } },
            ])
                .session(sx)
                .exec(),
            ReviewModel.aggregate<{ _id: Types.ObjectId; avg: number; n: number }>([
                { $match: { agencyId: { $in: ids }, status: "published" } },
                { $group: { _id: "$agencyId", avg: { $avg: "$stars" }, n: { $sum: 1 } } },
            ])
                .session(sx)
                .exec(),
            MessageModel.aggregate<{ _id: Types.ObjectId; hours: number }>([
                { $match: { agencyId: { $in: ids } } },
                {
                    $group: {
                        _id: { p: "$projectId", a: "$agencyId" },
                        agencyFirst: {
                            $min: {
                                $cond: [{ $eq: ["$senderId", "$agencyId"] }, "$createdAt", null],
                            },
                        },
                        otherFirst: {
                            $min: {
                                $cond: [{ $ne: ["$senderId", "$agencyId"] }, "$createdAt", null],
                            },
                        },
                    },
                },
                {
                    $match: {
                        agencyFirst: { $ne: null },
                        otherFirst: { $ne: null },
                        $expr: { $gt: ["$agencyFirst", "$otherFirst"] },
                    },
                },
                {
                    $group: {
                        _id: "$_id.a",
                        hours: {
                            $avg: {
                                $divide: [{ $subtract: ["$agencyFirst", "$otherFirst"] }, hour_ms],
                            },
                        },
                    },
                },
            ])
                .session(sx)
                .exec(),
        ]);

        const profile = new Map(profiles.map((p) => [p.userId.toString(), p]));
        const application = new Map<string, (typeof applications)[number]>();
        for (const a of applications) {
            if (!application.has(a.agencyUserId.toString()))
                application.set(a.agencyUserId.toString(), a);
        }
        const sponsored = new Set(campaigns.map((c) => c.agencyId.toString()));
        const load = new Map(active.map((a) => [a._id.toString(), a.n]));
        const review = new Map(reviews.map((r) => [r._id.toString(), r]));
        const response = new Map(replies.map((r) => [r._id.toString(), r.hours]));

        return new Map(
            ids.map((id) => {
                const key = id.toString();
                const p = profile.get(key);
                const a = application.get(key);
                const r = review.get(key);
                const facts: AgencyFacts = {
                    profile: p
                        ? {
                              stack: p.stack,
                              domains: p.domains,
                              minimumProjectMinor: p.minimumProjectMinor ?? null,
                              capacity: p.capacity
                                  ? {
                                        concurrentProjects: p.capacity.concurrentProjects,
                                        availableFrom: p.capacity.availableFrom ?? null,
                                    }
                                  : null,
                              activeProjects: load.get(key) ?? 0,
                          }
                        : null,
                    teamSize: p?.teamSize ?? null,
                    tier: a?.tier ?? null,
                    affiliated: a?.affiliated === true,
                    sponsored: sponsored.has(key),
                    reviews: { average: r ? r.avg : null, count: r?.n ?? 0 },
                    responseHours: response.get(key) ?? null,
                };
                return [key, facts] as const;
            }),
        );
    }

    /** The fit of one agency for one project, with or without a bid. Sponsorship is not read. */
    public fit(
        project: ProjectNeeds,
        facts: AgencyFacts,
        bid: { amountMinor: number; weeks: number } | null,
        config: RankingConfig,
        now = new Date(),
    ): FitResult {
        return scoreFit(
            {
                project,
                agency: facts.profile,
                bid,
                reviews: facts.reviews,
                responseHours: facts.responseHours,
                now,
            },
            config,
        );
    }

    /** The label an agency's row carries, derived from data only (M10-T05). `bestMatch` is decided by the list. */
    public labels(facts: AgencyFacts, bestMatch: boolean): BidLabel[] {
        return [
            ...(bestMatch ? (["BEST MATCH"] as const) : []),
            ...(facts.sponsored ? (["SPONSORED"] as const) : []),
            ...(facts.affiliated ? (["AFFILIATED"] as const) : []),
        ];
    }
}

export const rankingService = new RankingService();
