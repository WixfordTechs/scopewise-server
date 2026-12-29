import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    ConflictError,
    InvalidIdError,
    NotFoundError,
    PreconditionFailedError,
    ValidationError,
} from "@shared/errors/app.error.js";
import { LibraryFeatureModel } from "@modules/library/models/library-feature.model.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import {
    eligibilityService,
    type EligibilityService,
} from "@modules/verification/services/eligibility.service.js";
import { snapshot_limit, type CampaignStatus } from "@modules/marketplace/marketplace.constants.js";
import { CampaignModel } from "@modules/marketplace/models/sponsorship-campaign.model.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";

const oid = (value: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError("Campaign is not a valid id.");
    return new Types.ObjectId(value);
};

/**
 * Sponsorship campaigns (M-04). Approving needs an agency that may bid today (verified, not suspended). Reject and
 * stop are final and carry a reason. Nothing here touches a fit score and no charge is created (X-MKT-01, X-FIN-02).
 */
export class SponsorshipService {
    constructor(
        private readonly audit: AuditService = auditService,
        private readonly eligibility: EligibilityService = eligibilityService,
    ) {}

    public async snapshot(session?: ClientSession) {
        const sx = session ?? null;
        const rows = await CampaignModel.find()
            .sort({ status: 1, createdAt: -1 })
            .limit(snapshot_limit)
            .session(sx)
            .lean()
            .exec();
        const names = new Map(
            (
                await AgencyProfileModel.find({ userId: { $in: rows.map((r) => r.agencyId) } })
                    .select({ userId: 1, agencyName: 1 })
                    .session(sx)
                    .lean()
                    .exec()
            ).map((a) => [a.userId.toString(), a.agencyName]),
        );
        const verified = new Map<string, boolean>();
        for (const row of rows) {
            const key = row.agencyId.toString();
            if (!verified.has(key)) verified.set(key, (await this.eligibility.canBid(key)).allowed);
        }
        return {
            campaigns: rows.map((c) => ({
                id: c._id.toString(),
                agency: names.get(c.agencyId.toString()) ?? "Unnamed agency",
                categories: c.categories,
                status: c.status,
                sinceAt: (c.startedAt ?? c.createdAt).toISOString(),
                verified: verified.get(c.agencyId.toString()) ?? false,
                affiliated: c.affiliated,
                affiliationDisclosed: c.affiliationDisclosed,
                impressions: c.impressions,
                clicks: c.clicks,
                reason: c.decisionReason,
                amountMinor: c.amountMinor ?? 0,
                paymentStatus: c.paymentStatus ?? "unpaid",
                paidAt: c.paidAt?.toISOString() ?? null,
            })),
        };
    }

    /** What the agency sees: its latest campaign, whether it may apply, and the categories it can pick. */
    public async mine(agencyId: string) {
        const id = oid(agencyId);
        const [latest, fit, categories] = await Promise.all([
            CampaignModel.findOne({ agencyId: id }).sort({ createdAt: -1 }).lean().exec(),
            this.eligibility.canBid(agencyId),
            LibraryFeatureModel.distinct("category").exec(),
        ]);
        const open = latest?.status === "pending" || latest?.status === "active";
        return {
            campaign: latest
                ? {
                      id: latest._id.toString(),
                      status: latest.status,
                      categories: latest.categories,
                      since: (latest.startedAt ?? latest.createdAt).toISOString(),
                      impressions: latest.impressions,
                      clicks: latest.clicks,
                      reason:
                          latest.status === "rejected" || latest.status === "stopped"
                              ? latest.decisionReason
                              : null,
                      /** The placement fee collection: one-off per campaign, sandbox only today. */
                      amountMinor: latest.amountMinor ?? 0,
                      paymentStatus: latest.paymentStatus ?? "unpaid",
                      paidAt: latest.paidAt?.toISOString() ?? null,
                      paymentSandbox: latest.paymentSandbox ?? true,
                  }
                : null,
            canApply: fit.allowed && !open,
            blockedReason: open
                ? "You already have an open campaign."
                : fit.allowed
                  ? null
                  : (fit.reasons[0] ?? "Your agency is not verified."),
            categories: categories.sort(),
        };
    }

    /** An agency applies for itself: it must be eligible to bid, pick known categories, and disclose any affiliation. */
    public async applyAsAgency(
        agencyId: string,
        input: { categories: string[]; affiliated: boolean; affiliationDisclosed: boolean },
        session: ClientSession,
    ): Promise<string> {
        const fit = await this.eligibility.canBid(agencyId);
        if (!fit.allowed) {
            throw new PreconditionFailedError(
                fit.reasons[0] ?? "Your agency must be verified before it can be sponsored.",
            );
        }
        const known = new Set(
            await LibraryFeatureModel.distinct("category").session(session).exec(),
        );
        const unknown = input.categories.filter((c) => !known.has(c));
        if (unknown.length > 0) {
            throw new ValidationError([
                { field: "categories", message: `Unknown category: ${unknown[0]}.` },
            ]);
        }
        if (input.affiliated && !input.affiliationDisclosed) {
            throw new ValidationError([
                {
                    field: "affiliationDisclosed",
                    message: "Say that the sponsored profile is affiliated, so it can be labelled.",
                },
            ]);
        }
        return this.apply(agencyId, input, session);
    }

    /** The agency's application. */
    public async apply(
        agencyId: string,
        input: { categories: string[]; affiliated: boolean; affiliationDisclosed: boolean },
        session?: ClientSession,
    ): Promise<string> {
        try {
            const [doc] = await CampaignModel.create(
                [{ agencyId: oid(agencyId), ...input }],
                session ? { session } : undefined,
            );
            return doc!._id.toString();
        } catch (error) {
            if ((error as { code?: number }).code === 11000) {
                throw new ConflictError("This agency already has an open campaign.");
            }
            throw error;
        }
    }

    public async approve(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const campaign = await this.load(id, session);
        if (campaign.status !== "pending")
            throw new ConflictError("Only a pending campaign can be approved.");
        const agencyId = campaign.agencyId.toString();
        const fit = await this.eligibility.canBid(agencyId);
        if (!fit.allowed) {
            throw new ConflictError(
                `This agency cannot be sponsored: ${fit.reasons[0] ?? "it is not verified."}`,
            );
        }
        await this.move(
            campaign._id,
            "pending",
            { status: "active", startedAt: new Date(), decidedBy: new Types.ObjectId(staff.id) },
            session,
        );
        await this.record(
            "sponsorship.approved",
            staff,
            campaign._id,
            { categories: campaign.categories.join(", ") },
            session,
        );
        await this.notice(
            agencyId,
            "approved",
            "Your sponsorship was approved",
            "Your listing now carries the Sponsored label.",
            campaign._id,
            session,
        );
        return this.snapshot(session);
    }

    public async reject(
        staff: AuthenticatedStaff,
        id: string,
        reason: string,
        session: ClientSession,
    ) {
        const campaign = await this.load(id, session);
        if (campaign.status !== "pending")
            throw new ConflictError("Only a pending campaign can be rejected.");
        await this.move(
            campaign._id,
            "pending",
            { status: "rejected", decisionReason: reason, decidedBy: new Types.ObjectId(staff.id) },
            session,
        );
        await this.record("sponsorship.rejected", staff, campaign._id, { reason }, session);
        await this.notice(
            campaign.agencyId.toString(),
            "rejected",
            "Your sponsorship was not approved",
            "You can apply again.",
            campaign._id,
            session,
        );
        return this.snapshot(session);
    }

    public async stop(
        staff: AuthenticatedStaff,
        id: string,
        reason: string,
        session: ClientSession,
    ) {
        const campaign = await this.load(id, session);
        if (campaign.status !== "active")
            throw new ConflictError("Only an active campaign can be stopped.");
        await this.move(
            campaign._id,
            "active",
            { status: "stopped", decisionReason: reason, decidedBy: new Types.ObjectId(staff.id) },
            session,
        );
        await this.record("sponsorship.stopped", staff, campaign._id, { reason }, session);
        await this.notice(
            campaign.agencyId.toString(),
            "stopped",
            "Your sponsorship was stopped",
            "The Sponsored label was removed.",
            campaign._id,
            session,
        );
        return this.snapshot(session);
    }

    private async load(id: string, session: ClientSession) {
        const doc = await CampaignModel.findById(oid(id)).session(session).exec();
        if (!doc) throw new NotFoundError("That campaign does not exist.");
        return doc;
    }

    private async move(
        _id: Types.ObjectId,
        expected: CampaignStatus,
        set: Record<string, unknown>,
        session: ClientSession,
    ) {
        const res = await CampaignModel.updateOne(
            { _id, status: expected },
            { $set: set },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That campaign changed. Reload and try again.");
    }

    private async record(
        event: "sponsorship.approved" | "sponsorship.rejected" | "sponsorship.stopped",
        staff: AuthenticatedStaff,
        targetId: Types.ObjectId,
        metadata: Record<string, string>,
        session: ClientSession,
    ) {
        await this.audit.record(
            { event, actorId: staff.id, targetType: "campaign", targetId, metadata },
            { session },
        );
    }

    private async notice(
        userId: string,
        what: string,
        title: string,
        subtitle: string,
        campaignId: Types.ObjectId,
        session: ClientSession,
    ) {
        await queueNotice(
            {
                userId,
                kind: `sponsorship.${what}`,
                title,
                subtitle,
                key: `campaign:${campaignId.toString()}:${what}`,
            },
            session,
        );
    }
}

export const sponsorshipService = new SponsorshipService();
