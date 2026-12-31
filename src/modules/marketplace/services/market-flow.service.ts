import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    ConflictError,
    NotFoundError,
    PreconditionFailedError,
    ValidationError,
} from "@shared/errors/app.error.js";
import { decodeCursor, encodeCursor, seekCondition } from "@shared/http/pagination.js";
import {
    rankingService,
    type ProjectNeeds,
    type RankingService,
} from "@modules/marketplace/services/ranking.service.js";
import { recordActivity } from "@modules/delivery/services/activity.js";
import { IntroductionModel } from "@modules/marketplace/models/introduction.model.js";
import { LegalPageModel } from "@modules/settings/models/legal-page.model.js";
import { NdaAcceptanceModel } from "@modules/marketplace/models/nda-acceptance.model.js";
import { publishGate, type PublishGate } from "@modules/marketplace/publish-gate.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { ScopePackModel } from "@modules/scope/models/scope-pack.model.js";
import { flagOnRefusal } from "@modules/marketplace/services/contact-guard.js";
import { findContactInfo } from "@modules/profile/services/contact-info.js";
import {
    eligibilityService,
    type EligibilityService,
} from "@modules/verification/services/eligibility.service.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { ReviewModel } from "@modules/delivery/models/review.model.js";
import { milestone_revision_limit } from "@modules/delivery/delivery.constants.js";
import { loadNames } from "@modules/delivery/services/names.js";
import {
    bid_rules,
    compare_limit,
    shortlist_limit,
    type BidStatus,
} from "@modules/marketplace/marketplace.constants.js";
import type { z } from "zod";
import type { placeBidSchema } from "@modules/marketplace/market.schemas.js";
import { subscriptionGate, type SubscriptionGate } from "@modules/marketplace/subscription-gate.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { ProjectModel, type ProjectDoc } from "@modules/marketplace/models/project.model.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";

/** A wrong or foreign id is a plain 404, never a 403 that confirms the record exists (P10 J-12). */
const oid = (value: string, what = "That record"): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new NotFoundError(`${what} does not exist.`);
    return new Types.ObjectId(value);
};

export interface PageQuery {
    readonly limit: number;
    readonly cursor?: string | undefined;
}

/** The filter that resumes after the last row of the previous page (newest first), or nothing for the first page. */
const resume = (
    cursor: string | undefined,
    field: "createdAt" | "postedAt",
): Record<string, unknown>[] => {
    if (!cursor) return [];
    const at = decodeCursor(cursor, ["at", "id"] as const);
    return [
        seekCondition({
            field,
            direction: "desc",
            value: new Date(String(at.at)),
            id: new Types.ObjectId(String(at.id)),
        }),
    ];
};

/** Trims the extra row read to learn whether another page exists, and builds the next cursor from the last row. */
const slice = <T extends { _id: Types.ObjectId }>(
    rows: T[],
    limit: number,
    at: (row: T) => Date,
): { page: T[]; next: string | null } => {
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
        page,
        next:
            rows.length > limit && last
                ? encodeCursor({ at: at(last).toISOString(), id: last._id.toString() })
                : null,
    };
};

/** What a bid body carries after validation: the same shape places and revises (D1-D3). */
export type BidInput = z.infer<typeof placeBidSchema>;

const day_ms = 86_400_000;

/** How many of the newest matches a fit or budget sort reads (no cursor past it). */
const browse_window = 200;

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type BrowseQuery = PageQuery & {
    q?: string | undefined;
    stack?: string[] | undefined;
    domain?: string[] | undefined;
    minBudgetMinor?: number | undefined;
    maxBudgetMinor?: number | undefined;
    sort: "newest" | "fit" | "budget";
    includeBelow: boolean;
};

/** What a project asks for, in the shape the fit score reads. */
const needsOf = (project: ProjectDoc): ProjectNeeds => ({
    stack: project.stack ?? [],
    domains: project.domains ?? [],
    budgetMinor: project.budgetMinor,
    desiredWeeks: project.desiredWeeks ?? null,
});

/** Signed distance of a price from the client's budget in basis points; null when there is no budget to compare. */
export const deviationOf = (amountMinor: number, budgetMinor: number): number | null =>
    budgetMinor > 0 ? Math.round(((amountMinor - budgetMinor) * 10_000) / budgetMinor) : null;

export const isExpired = (validUntil: Date | null, now: Date): boolean =>
    validUntil !== null && validUntil.getTime() <= now.getTime();

/** A bid is live while its validity has not passed; bids placed before validity existed never expire. */
const stillValid = (now: Date) => ({ $or: [{ validUntil: null }, { validUntil: { $gt: now } }] });

/** X-MSG-01: free text that carries contact details is refused with a field error, never silently masked. */
export const assertNoContact = (fields: Record<string, string | string[] | undefined>): void => {
    for (const [field, value] of Object.entries(fields)) {
        for (const text of Array.isArray(value) ? value : value ? [value] : []) {
            const found = findContactInfo(text);
            if (found.length > 0) {
                throw new ValidationError(
                    [
                        {
                            field,
                            message: `Remove contact details (${found[0]?.kind}) from this field: they cannot be shared before a bid is approved.`,
                        },
                    ],
                    "This text contains contact details that cannot be shared yet.",
                );
            }
        }
    }
};

/**
 * Client and agency commands for the marketplace journey (P10 J-01…J-05). Every read and write names who is asking:
 * a client only reaches its own projects, an agency only published, un-hired ones (or the one it was hired for).
 */
export class MarketFlowService {
    constructor(
        private readonly audit: AuditService = auditService,
        private readonly eligibility: EligibilityService = eligibilityService,
        private readonly subscription: SubscriptionGate = subscriptionGate,
        private readonly ranking: RankingService = rankingService,
        private readonly publishing: PublishGate = publishGate,
    ) {}

    // ---- client: projects -----------------------------------------------------------------------------------

    public async createDraft(
        clientId: string,
        input: {
            title: string;
            scope: string[];
            budgetMinor: number;
            stack?: string[];
            domains?: string[];
            desiredWeeks?: number | null;
            briefId?: string | null;
        },
        session: ClientSession,
    ): Promise<string> {
        assertNoContact({ title: input.title, scope: input.scope });
        const { briefId, ...rest } = input;
        if (briefId) await this.ownBrief(clientId, briefId, session);
        const [doc] = await ProjectModel.create(
            [
                {
                    ...rest,
                    briefId: briefId ? oid(briefId, "That brief") : null,
                    clientId: oid(clientId),
                    status: "draft",
                },
            ],
            { session },
        );
        return doc!._id.toString();
    }

    public async updateDraft(
        clientId: string,
        id: string,
        input: {
            title?: string;
            scope?: string[];
            budgetMinor?: number;
            stack?: string[];
            domains?: string[];
            desiredWeeks?: number | null;
            briefId?: string | null;
        },
        session: ClientSession,
    ): Promise<void> {
        assertNoContact({ title: input.title, scope: input.scope });
        if (input.briefId) await this.ownBrief(clientId, input.briefId, session);
        const set = Object.fromEntries(
            Object.entries({
                ...input,
                briefId: input.briefId ? oid(input.briefId, "That brief") : input.briefId,
            }).filter(([, v]) => v !== undefined),
        );
        const res = await ProjectModel.updateOne(
            { _id: oid(id), clientId: oid(clientId), status: "draft" },
            { $set: set },
            { session },
        ).exec();
        if (res.matchedCount === 0) await this.explainMissing(clientId, id, session);
    }

    /**
     * The client withdraws a published project that has no agency yet. Its live bids end with it (D2: a bid ends
     * early when the project closes) and each agency is told once. After a hire the project is not cancelled here:
     * that goes through the cancellation rules (D6, R4).
     */
    public async cancel(clientId: string, id: string, session: ClientSession): Promise<void> {
        const project = await this.ownProject(clientId, id, session);
        const moved = await ProjectModel.updateOne(
            { _id: project._id, status: { $in: ["draft", "published"] }, agencyId: null },
            { $set: { status: "closed", closedReason: "cancelled" } },
            { session },
        ).exec();
        if (moved.matchedCount === 0) {
            throw new ConflictError("Only a project without an agency can be cancelled here.");
        }
        const live = await BidModel.find({
            projectId: project._id,
            status: { $in: ["submitted", "shortlisted"] },
        })
            .session(session)
            .lean()
            .exec();
        await BidModel.updateMany(
            { _id: { $in: live.map((b) => b._id) } },
            { $set: { status: "rejected" } },
            { session },
        ).exec();
        await this.audit.record(
            {
                event: "market.project_cancelled",
                actorId: clientId,
                targetType: "project",
                targetId: project._id,
                metadata: { from: project.status, bidsClosed: live.length },
            },
            { session },
        );
        for (const bid of live) {
            await queueNotice(
                {
                    userId: bid.agencyId.toString(),
                    kind: "market.bid_closed",
                    title: "A project you bid on was withdrawn",
                    subtitle: "The client closed it before choosing an agency.",
                    key: `bid:${bid._id.toString()}:project_cancelled`,
                },
                session,
            );
        }
    }

    public async publish(clientId: string, id: string, session: ClientSession): Promise<void> {
        const project = await this.ownProject(clientId, id, session);
        if (project.status !== "draft") throw new ConflictError("Only a draft can be published.");
        let scopePackNumber: number | null = null;
        if (project.briefId) {
            const pack = await ScopePackModel.findOne({
                briefId: project.briefId,
                status: "locked",
            })
                .session(session)
                .lean()
                .exec();
            if (!pack) {
                throw new ValidationError(
                    [
                        {
                            field: "briefId",
                            message: "Confirm the Scope Pack for this brief before publishing.",
                        },
                    ],
                    "The project is not ready to publish.",
                );
            }
            scopePackNumber = pack.number;
            if (project.scope.length === 0) {
                // The confirmed scope is the project's scope: what the client agreed to, in their own words.
                project.scope = pack.items
                    .filter((item) => item.status === "confirmed" || item.status === "assumed")
                    .map((item) => item.name.slice(0, 200))
                    .slice(0, 30);
            }
        }
        const gate = await this.publishing.check(project);
        if (!gate.allowed) {
            throw new PreconditionFailedError(
                gate.reason ??
                    "The estimate review must be approved before this project is published.",
            );
        }
        if (project.scope.length === 0) {
            throw new ValidationError(
                [{ field: "scope", message: "Add at least one scope line before publishing." }],
                "The project is not ready to publish.",
            );
        }
        if (project.budgetMinor <= 0) {
            throw new ValidationError(
                [{ field: "budgetMinor", message: "Set a budget above zero before publishing." }],
                "The project is not ready to publish.",
            );
        }
        const res = await ProjectModel.updateOne(
            { _id: project._id, status: "draft" },
            {
                $set: {
                    status: "published",
                    postedAt: new Date(),
                    scope: project.scope,
                    scopePackNumber,
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0) throw new ConflictError("That project was just changed.");
        // Publishing turns the source brief into a kept record: a submitted brief is never purged as an
        // abandoned draft, so its scope, Scope Packs and estimate history stay with the live project.
        if (project.briefId) {
            const submittedAt = new Date();
            const submitted = await BriefModel.findOneAndUpdate(
                { _id: project.briefId, userId: oid(clientId), status: "draft" },
                {
                    $set: {
                        status: "submitted",
                        submittedAt,
                        purgeAfter: null,
                        updatedAt: submittedAt,
                    },
                    $inc: { version: 1 },
                },
                { session, returnDocument: "after" },
            ).exec();
            if (submitted) {
                await this.audit.record(
                    {
                        event: "brief.submitted",
                        actorId: clientId,
                        targetType: "user",
                        targetId: clientId,
                        metadata: {
                            briefId: project.briefId.toString(),
                            version: submitted.version,
                        },
                    },
                    { session },
                );
            }
        }
        await this.audit.record(
            {
                event: "market.project_published",
                actorId: clientId,
                targetType: "project",
                targetId: project._id,
                metadata: { budgetMinor: project.budgetMinor },
            },
            { session },
        );
    }

    public async myProjects(clientId: string, query: PageQuery, session?: ClientSession) {
        const rows = await ProjectModel.find({
            $and: [{ clientId: oid(clientId) }, ...resume(query.cursor, "createdAt")],
        })
            .sort({ createdAt: -1, _id: -1 })
            .limit(query.limit + 1)
            .session(session ?? null)
            .lean()
            .exec();
        const { page, next } = slice(rows, query.limit, (r) => r.createdAt);
        return { projects: await this.views(page, "client", session), next };
    }

    // ---- one project, seen by whoever asks ---------------------------------------------------------------------

    public async project(userId: string, id: string, session?: ClientSession) {
        const project = await ProjectModel.findById(oid(id))
            .session(session ?? null)
            .lean()
            .exec();
        if (!project) throw new NotFoundError("That project does not exist.");
        const isClient = project.clientId.toString() === userId;
        const isHired = project.agencyId?.toString() === userId;
        const open = project.status === "published" && project.agencyId === null;
        if (!isClient && !isHired && !open) throw new NotFoundError("That project does not exist.");
        if (!isClient && !isHired) {
            // Only an agency can look at someone else's open project; to anyone else it does not exist.
            const agency = await UserRoleModel.exists({
                userId: oid(userId),
                role: "agency",
            }).session(session ?? null);
            if (!agency) throw new NotFoundError("That project does not exist.");
            await this.requireBidder(userId);
        }
        const role = isClient ? "client" : isHired ? "hired_agency" : "agency";
        return (await this.views([project], role, session, userId))[0]!;
    }

    // ---- agency: browse and bid ------------------------------------------------------------------------------

    /**
     * Open projects for an agency (R1-06). Newest first pages by cursor. Sorting by fit or budget reads a window of
     * the newest `browse_window` matches and returns the top of it with no cursor. Projects whose fit for this
     * agency is below the minimum are left out and counted, unless asked for; a project that names nothing to match
     * is always listed.
     */
    public async browse(agencyId: string, query: BrowseQuery, session?: ClientSession) {
        await this.requireBidder(agencyId);
        const filters: Record<string, unknown>[] = [{ status: "published", agencyId: null }];
        if (query.q) {
            // A word in the title, the scope lines or the stack finds the project, so a search by what the
            // client asked for works when the title is only a label.
            const text = { $regex: escapeRegex(query.q), $options: "i" };
            filters.push({ $or: [{ title: text }, { scope: text }, { stack: text }] });
        }
        if (query.stack?.length) filters.push({ stack: { $in: query.stack } });
        if (query.domain?.length) filters.push({ domains: { $in: query.domain } });
        if (query.minBudgetMinor !== undefined || query.maxBudgetMinor !== undefined) {
            filters.push({
                budgetMinor: {
                    ...(query.minBudgetMinor !== undefined ? { $gte: query.minBudgetMinor } : {}),
                    ...(query.maxBudgetMinor !== undefined ? { $lte: query.maxBudgetMinor } : {}),
                },
            });
        }
        const windowed = query.sort !== "newest";
        const rows = await ProjectModel.find({
            $and: [...filters, ...(windowed ? [] : resume(query.cursor, "postedAt"))],
        })
            .sort({ postedAt: -1, _id: -1 })
            .limit(windowed ? browse_window : query.limit + 1)
            .session(session ?? null)
            .lean()
            .exec();
        const { page, next } = windowed
            ? { page: rows, next: null }
            : slice(rows, query.limit, (r) => r.postedAt);
        const [config, views] = await Promise.all([
            this.ranking.config(session),
            this.views(page, "agency", session, agencyId),
        ]);
        const listed = views.filter(
            (v) => query.includeBelow || v.fit === null || v.fit >= config.minimumFit,
        );
        if (query.sort === "fit") listed.sort((a, b) => (b.fit ?? -1) - (a.fit ?? -1));
        if (query.sort === "budget") listed.sort((a, b) => b.budgetMinor - a.budgetMinor);
        return {
            projects: windowed ? listed.slice(0, query.limit) : listed,
            next,
            hiddenBelowFit: views.length - listed.length,
        };
    }

    /** The fit stored on a bid when it is placed or revised; null when the project names nothing to match. */
    private async fitOf(
        project: ProjectDoc,
        agencyId: string,
        offer: { amountMinor: number; weeks: number },
        session: ClientSession,
    ): Promise<number | null> {
        const [config, facts] = await Promise.all([
            this.ranking.config(session),
            this.ranking.facts([oid(agencyId)], session),
        ]);
        const mine = facts.get(oid(agencyId).toString());
        return mine ? this.ranking.fit(needsOf(project), mine, offer, config).fit : null;
    }

    /** D8: contact details in a bid are refused, counted, and flagged for staff on the third attempt. */
    private async refuseContact(
        agencyId: string,
        project: { _id: Types.ObjectId },
        input: BidInput,
        bidId?: Types.ObjectId,
    ): Promise<void> {
        await flagOnRefusal(agencyId, { location: "Bid", projectId: project._id, bidId }, () =>
            assertNoContact({
                note: input.note,
                leftOut: input.leftOut,
                deviationReason: input.deviationReason,
                milestones: input.milestones.map((m) => m.scope),
            }),
        );
    }

    /** Checks one offer against the bid rules and returns the stored form. Used to place and to revise (D1-D3). */
    private offer(project: { budgetMinor: number }, input: BidInput, now: Date) {
        const deviationBps = deviationOf(input.amountMinor, project.budgetMinor);
        const outside =
            deviationBps !== null && Math.abs(deviationBps) > bid_rules.deviationLimitBps;
        const reason = input.deviationReason?.trim() ?? "";
        if (outside && reason.length < bid_rules.deviationReasonLength.min) {
            throw new ValidationError(
                [
                    {
                        field: "deviationReason",
                        message: `Your price is more than ${bid_rules.deviationLimitBps / 100}% away from the client's budget. Explain why in at least ${bid_rules.deviationReasonLength.min} characters.`,
                    },
                ],
                "This price needs a reason.",
            );
        }
        return {
            amountMinor: input.amountMinor,
            weeks: input.weeks,
            note: input.note ?? null,
            leftOut: input.leftOut,
            milestones: input.milestones,
            deviationBps,
            deviationReason: outside ? reason : null,
            validUntil: new Date(now.getTime() + input.validDays * day_ms),
        };
    }

    /** A bid needs the project's NDA accepted, once an NDA is published. */
    private async requireNda(
        agencyId: string,
        projectId: Types.ObjectId,
        session: ClientSession,
    ): Promise<void> {
        if ((await this.currentNda(session)) === null) return;
        const accepted = await NdaAcceptanceModel.exists({
            projectId,
            userId: oid(agencyId),
        }).session(session);
        if (!accepted) throw new PreconditionFailedError("Accept the NDA for this project to bid.");
    }

    /** The version of the NDA the platform currently publishes, or null when none is published (development: no gate). */
    private async currentNda(session?: ClientSession): Promise<number | null> {
        const page = await LegalPageModel.findOne({ page: "nda" })
            .select({ history: { $slice: -1 } })
            .session(session ?? null)
            .lean()
            .exec();
        return page?.history[0]?.version ?? null;
    }

    /**
     * An agency accepts the project's NDA (X-MKT-02): the version, the time and the user are recorded and staff can
     * read them. Accepting twice changes nothing. With no published NDA there is nothing to accept.
     */
    public async acceptNda(
        agencyId: string,
        projectId: string,
        session: ClientSession,
    ): Promise<{ version: number; acceptedAt: string }> {
        await this.requireBidder(agencyId);
        const project = await ProjectModel.findOne({ _id: oid(projectId), status: "published" })
            .session(session)
            .lean()
            .exec();
        if (!project) throw new NotFoundError("That project does not exist.");
        const version = await this.currentNda(session);
        if (version === null)
            throw new ConflictError("There is no NDA to accept for this project.");
        const existing = await NdaAcceptanceModel.findOne({
            projectId: project._id,
            userId: oid(agencyId),
        })
            .session(session)
            .lean()
            .exec();
        if (existing) {
            return { version: existing.version, acceptedAt: existing.acceptedAt.toISOString() };
        }
        const [row] = await NdaAcceptanceModel.create(
            [{ projectId: project._id, userId: oid(agencyId), version }],
            { session },
        );
        if (!row) throw new ConflictError("The NDA could not be recorded.");
        await this.audit.record(
            {
                event: "market.nda_accepted",
                actorId: agencyId,
                targetType: "project",
                targetId: project._id,
                metadata: { version },
            },
            { session },
        );
        return { version, acceptedAt: row.acceptedAt.toISOString() };
    }

    public async bid(
        agencyId: string,
        projectId: string,
        input: BidInput,
        session: ClientSession,
    ): Promise<string> {
        await this.requireBidder(agencyId);
        const gate = await this.subscription.canBid(agencyId);
        if (!gate.allowed) {
            throw new PreconditionFailedError(
                gate.reason ?? "An active subscription is needed to bid.",
            );
        }
        const now = new Date();
        const project = await ProjectModel.findOne({
            _id: oid(projectId),
            status: "published",
            agencyId: null,
        })
            .session(session)
            .exec();
        if (!project) throw new NotFoundError("That project does not exist.");
        await this.requireNda(agencyId, project._id, session);
        await this.refuseContact(agencyId, project, input);
        const offer = this.offer(project, input, now);
        const fit = await this.fitOf(project, agencyId, offer, session);
        let doc;
        try {
            [doc] = await BidModel.create(
                [{ projectId: project._id, agencyId: oid(agencyId), fit, ...offer }],
                { session },
            );
        } catch (error) {
            if ((error as { code?: number }).code === 11000) {
                throw new ConflictError("You already have a bid on this project.");
            }
            throw error;
        }
        if (!doc) throw new ConflictError("The bid could not be created.");
        await this.audit.record(
            {
                event: "market.bid_placed",
                actorId: agencyId,
                targetType: "bid",
                targetId: doc._id,
                metadata: {
                    amountMinor: offer.amountMinor,
                    weeks: offer.weeks,
                    deviationBps: offer.deviationBps,
                    validDays: input.validDays,
                },
            },
            { session },
        );
        await queueNotice(
            {
                userId: project.clientId.toString(),
                kind: "market.bid_received",
                title: "You received a new bid",
                subtitle: "Open the project to review it.",
                key: `bid:${doc._id.toString()}:received`,
            },
            session,
        );
        return doc._id.toString();
    }

    /**
     * Replaces the offer on a live bid (D3). The previous offer is kept in `revisions`; a revision restarts the
     * validity window; a shortlisted bid tells the client there is a new version. The version is a compare-and-set
     * so two revisions cannot both succeed.
     */
    public async revise(
        agencyId: string,
        bidId: string,
        input: BidInput,
        session: ClientSession,
    ): Promise<void> {
        await this.requireBidder(agencyId);
        const now = new Date();
        const bid = await BidModel.findOne({ _id: oid(bidId), agencyId: oid(agencyId) })
            .session(session)
            .exec();
        if (!bid) throw new NotFoundError("That bid does not exist.");
        if (bid.status !== "submitted" && bid.status !== "shortlisted") {
            throw new ConflictError("Only a live bid can be revised.");
        }
        const project = await ProjectModel.findOne({
            _id: bid.projectId,
            status: "published",
            agencyId: null,
        })
            .session(session)
            .exec();
        if (!project) throw new ConflictError("This project is no longer taking bids.");
        await this.refuseContact(agencyId, project, input, bid._id);
        const offer = this.offer(project, input, now);
        const wasShortlisted = bid.status === "shortlisted";
        const res = await BidModel.updateOne(
            { _id: bid._id, status: bid.status, version: bid.version },
            {
                $set: { ...offer, fit: await this.fitOf(project, agencyId, offer, session) },
                $inc: { version: 1 },
                $push: {
                    revisions: {
                        version: bid.version,
                        amountMinor: bid.amountMinor,
                        weeks: bid.weeks,
                        note: bid.note,
                        leftOut: bid.leftOut,
                        milestones: bid.milestones,
                        deviationBps: bid.deviationBps,
                        deviationReason: bid.deviationReason,
                        validUntil: bid.validUntil,
                        replacedAt: now,
                    },
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That bid was just changed. Reload it.");
        await this.audit.record(
            {
                event: "market.bid_revised",
                actorId: agencyId,
                targetType: "bid",
                targetId: bid._id,
                metadata: {
                    amountMinor: offer.amountMinor,
                    weeks: offer.weeks,
                    deviationBps: offer.deviationBps,
                    version: bid.version + 1,
                    wasShortlisted,
                },
            },
            { session },
        );
        if (wasShortlisted) {
            await queueNotice(
                {
                    userId: project.clientId.toString(),
                    kind: "market.bid_revised",
                    title: "A shortlisted bid has a new version",
                    subtitle: "Review the changes before you decide.",
                    key: `bid:${bid._id.toString()}:v${bid.version + 1}`,
                },
                session,
            );
        }
    }

    /** D3: a bid can be withdrawn at any point before the client hires; after that it is a won contract. */
    public async withdraw(agencyId: string, bidId: string, session: ClientSession): Promise<void> {
        const bid = await BidModel.findOneAndUpdate(
            {
                _id: oid(bidId),
                agencyId: oid(agencyId),
                status: { $in: ["submitted", "shortlisted"] },
            },
            { $set: { status: "withdrawn" } },
            { session, returnDocument: "before" },
        ).exec();
        if (bid) {
            await this.audit.record(
                {
                    event: "market.bid_withdrawn",
                    actorId: agencyId,
                    targetType: "bid",
                    targetId: bid._id,
                    metadata: { version: bid.version },
                },
                { session },
            );
            // The client's shortlist just lost a bid; tell them once so they can look at the rest.
            const project = await ProjectModel.findById(bid.projectId)
                .select({ clientId: 1 })
                .session(session)
                .lean()
                .exec();
            if (project) {
                await queueNotice(
                    {
                        userId: project.clientId.toString(),
                        kind: "market.bid_withdrawn",
                        title: "An agency withdrew its bid",
                        subtitle: "Open the project to see the bids that are left.",
                        key: `bid:${bid._id.toString()}:withdrawn`,
                    },
                    session,
                );
            }
            return;
        }
        const own = await BidModel.exists({ _id: oid(bidId), agencyId: oid(agencyId) }).session(
            session,
        );
        if (!own) throw new NotFoundError("That bid does not exist.");
        throw new ConflictError("This bid can no longer be withdrawn.");
    }

    public async myBids(agencyId: string, query: PageQuery, session?: ClientSession) {
        const rows = await BidModel.find({
            $and: [{ agencyId: oid(agencyId) }, ...resume(query.cursor, "createdAt")],
        })
            .sort({ createdAt: -1, _id: -1 })
            .limit(query.limit + 1)
            .session(session ?? null)
            .lean()
            .exec();
        const { page, next } = slice(rows, query.limit, (r) => r.createdAt);
        return { ...(await this.bidViews(page, session)), next };
    }

    // ---- client: bids ----------------------------------------------------------------------------------------

    public async bidsOn(
        clientId: string,
        projectId: string,
        query: PageQuery,
        session?: ClientSession,
    ) {
        const project = await ProjectModel.findOne({ _id: oid(projectId), clientId: oid(clientId) })
            .session(session ?? null)
            .lean()
            .exec();
        if (!project) throw new NotFoundError("That project does not exist.");
        const rows = await BidModel.find({
            $and: [
                {
                    projectId: project._id,
                    status: { $in: ["submitted", "shortlisted", "won", "rejected"] },
                },
                ...resume(query.cursor, "createdAt"),
            ],
        })
            .sort({ createdAt: -1, _id: -1 })
            .limit(query.limit + 1)
            .session(session ?? null)
            .lean()
            .exec();
        const { page, next } = slice(rows, query.limit, (r) => r.createdAt);
        return { ...(await this.bidViews(page, session)), next };
    }

    /**
     * The comparison a client decides from (M11-T04): price, weeks, milestones, team, reviews, response time and
     * fit side by side. Fit is recomputed now from current facts. Bids below the minimum fit are left out unless
     * asked for, and the count says how many. Sponsorship and affiliation appear as labels only; they never feed
     * the score.
     */
    public async compare(
        clientId: string,
        projectId: string,
        query: { sort: "fit" | "price" | "weeks" | "newest"; includeBelow: boolean },
        session?: ClientSession,
    ) {
        const project = await ProjectModel.findOne({ _id: oid(projectId), clientId: oid(clientId) })
            .session(session ?? null)
            .lean()
            .exec();
        if (!project) throw new NotFoundError("That project does not exist.");
        const rows = await BidModel.find({
            projectId: project._id,
            status: { $in: ["submitted", "shortlisted", "won", "rejected"] },
        })
            .sort({ createdAt: -1, _id: -1 })
            .limit(compare_limit + 1)
            .session(session ?? null)
            .lean()
            .exec();
        const cut = rows.length > compare_limit;
        const page = rows.slice(0, compare_limit);
        const now = new Date();
        const [config, facts, views, introduced] = await Promise.all([
            this.ranking.config(session),
            this.ranking.facts(
                page.map((r) => r.agencyId),
                session,
            ),
            this.bidViews(page, session),
            IntroductionModel.find({ projectId: project._id })
                .select({ agencyId: 1 })
                .session(session ?? null)
                .lean()
                .exec(),
        ]);
        const connected = new Set(introduced.map((i) => i.agencyId.toString()));

        const scored = page.map((row, index) => {
            const known = facts.get(row.agencyId.toString())!;
            const result = this.ranking.fit(
                needsOf(project),
                known,
                { amountMinor: row.amountMinor, weeks: row.weeks },
                config,
                now,
            );
            const live =
                ["submitted", "shortlisted"].includes(row.status) &&
                !isExpired(row.validUntil, now);
            return {
                row,
                view: views.bids[index]!,
                known,
                result,
                live,
                listed: result.fit === null || result.fit >= config.minimumFit,
            };
        });

        const candidates = scored.filter((s) => s.live && s.listed && s.result.fit !== null);
        const best = candidates
            .filter((s) => (s.result.fit ?? 0) >= config.bestMatchFrom)
            .sort(
                (a, b) =>
                    (b.result.fit ?? 0) - (a.result.fit ?? 0) ||
                    a.row.createdAt.getTime() - b.row.createdAt.getTime(),
            )[0];

        const shown = scored.filter((s) => query.includeBelow || s.listed);
        const order: Record<
            typeof query.sort,
            (a: (typeof scored)[number], b: (typeof scored)[number]) => number
        > = {
            fit: (a, b) =>
                (b.result.fit ?? -1) - (a.result.fit ?? -1) ||
                b.row.createdAt.getTime() - a.row.createdAt.getTime(),
            price: (a, b) => a.row.amountMinor - b.row.amountMinor,
            weeks: (a, b) => a.row.weeks - b.row.weeks,
            newest: (a, b) => b.row.createdAt.getTime() - a.row.createdAt.getTime(),
        };
        shown.sort(order[query.sort]);

        return {
            bids: shown.map((s) => ({
                ...s.view,
                fit: s.result.fit,
                factors: s.result.factors.map((f) => ({ ...f })),
                listed: s.listed,
                connected: connected.has(s.row.agencyId.toString()),
                labels: this.ranking.labels(s.known, best?.row._id.equals(s.row._id) === true),
                tier: s.known.tier,
                teamSize: s.known.teamSize,
                reviews: s.known.reviews,
                responseHours:
                    s.known.responseHours === null
                        ? null
                        : Math.round(s.known.responseHours * 10) / 10,
            })),
            hiddenBelowFit: query.includeBelow ? 0 : scored.filter((s) => !s.listed).length,
            minimumFit: config.minimumFit,
            cut,
        };
    }

    public async shortlist(clientId: string, bidId: string, session: ClientSession): Promise<void> {
        await this.decideBid(clientId, bidId, ["submitted"], "shortlisted", session);
    }

    public async reject(clientId: string, bidId: string, session: ClientSession): Promise<void> {
        await this.decideBid(clientId, bidId, ["submitted", "shortlisted"], "rejected", session);
    }

    /** J-05: one transaction sets the winner, rejects the live others, records the agency on the project. */
    /**
     * Records the introduction once. A replay, or a hire after a connection, finds the first record and changes
     * nothing, so the introduction keeps the offer the client saw when they first approved.
     */
    private async introduce(
        bid: {
            _id: Types.ObjectId;
            projectId: Types.ObjectId;
            agencyId: Types.ObjectId;
            amountMinor: number;
            weeks: number;
            version: number;
        },
        clientId: string,
        via: "connection" | "hire",
        session: ClientSession,
    ): Promise<boolean> {
        const result = await IntroductionModel.updateOne(
            { projectId: bid.projectId, agencyId: bid.agencyId },
            {
                $setOnInsert: {
                    clientId: oid(clientId),
                    bidId: bid._id,
                    via,
                    offer: {
                        amountMinor: bid.amountMinor,
                        weeks: bid.weeks,
                        version: bid.version,
                    },
                    fee: "not_charged",
                    introducedAt: new Date(),
                },
            },
            { upsert: true, session },
        ).exec();
        return result.upsertedCount === 1;
    }

    /**
     * The client approves a connection with a shortlisted agency (N-PROF-01, D8): contact details may be shared in
     * that conversation from now on, and the introduction is recorded. Hiring is a separate, later step.
     */
    public async connect(clientId: string, bidId: string, session: ClientSession): Promise<void> {
        const bid = await this.clientBid(clientId, bidId, session);
        if (bid.status !== "shortlisted") {
            throw new ConflictError("Shortlist the bid before approving a connection.");
        }
        if (isExpired(bid.validUntil, new Date())) {
            throw new ConflictError("This bid has expired. Ask the agency to revise it first.");
        }
        const project = await ProjectModel.findOne({
            _id: bid.projectId,
            clientId: oid(clientId),
            status: "published",
            agencyId: null,
        })
            .session(session)
            .lean()
            .exec();
        if (!project) throw new ConflictError("This project is no longer open.");
        const first = await this.introduce(bid, clientId, "connection", session);
        if (!first) return;
        await this.audit.record(
            {
                event: "market.connection_approved",
                actorId: clientId,
                targetType: "bid",
                targetId: bid._id,
                metadata: { amountMinor: bid.amountMinor, weeks: bid.weeks },
            },
            { session },
        );
        await queueNotice(
            {
                userId: bid.agencyId.toString(),
                kind: "market.connected",
                title: "A client approved a connection",
                subtitle: "You can now share contact details in the conversation.",
                key: `bid:${bid._id.toString()}:connected`,
            },
            session,
        );
    }

    public async hire(clientId: string, bidId: string, session: ClientSession): Promise<void> {
        const bid = await this.clientBid(clientId, bidId, session);
        if (!["submitted", "shortlisted"].includes(bid.status)) {
            throw new ConflictError("Only a live bid can be hired.");
        }
        if (isExpired(bid.validUntil, new Date())) {
            throw new ConflictError("This bid has expired. Ask the agency to revise it first.");
        }
        const claimed = await ProjectModel.updateOne(
            { _id: bid.projectId, clientId: oid(clientId), status: "published", agencyId: null },
            { $set: { agencyId: bid.agencyId, hiredAt: new Date() } },
            { session },
        ).exec();
        if (claimed.matchedCount === 0)
            throw new ConflictError("This project already has an agency.");
        await BidModel.updateOne({ _id: bid._id }, { $set: { status: "won" } }, { session }).exec();
        await this.introduce(bid, clientId, "hire", session);
        await recordActivity(session, {
            projectId: bid.projectId,
            actor: "client",
            kind: "hired",
            text: "The client hired the agency.",
            refId: bid._id.toString(),
        });
        const others = await BidModel.find({
            projectId: bid.projectId,
            _id: { $ne: bid._id },
            status: { $in: ["submitted", "shortlisted"] },
        })
            .session(session)
            .exec();
        await BidModel.updateMany(
            { _id: { $in: others.map((o) => o._id) } },
            { $set: { status: "rejected" } },
            { session },
        ).exec();
        await this.audit.record(
            {
                event: "market.bid_hired",
                actorId: clientId,
                targetType: "bid",
                targetId: bid._id,
                metadata: { amountMinor: bid.amountMinor, weeks: bid.weeks },
            },
            { session },
        );
        await queueNotice(
            {
                userId: bid.agencyId.toString(),
                kind: "market.hired",
                title: "You were hired",
                subtitle: "Propose a milestone plan to get started.",
                key: `bid:${bid._id.toString()}:won`,
            },
            session,
        );
        for (const other of others) {
            await queueNotice(
                {
                    userId: other.agencyId.toString(),
                    kind: "market.bid_closed",
                    title: "A project you bid on chose another agency",
                    subtitle: "Thank you for bidding.",
                    key: `bid:${other._id.toString()}:rejected`,
                },
                session,
            );
        }
    }

    // ---- helpers -----------------------------------------------------------------------------------------

    private async decideBid(
        clientId: string,
        bidId: string,
        from: BidStatus[],
        to: "shortlisted" | "rejected",
        session: ClientSession,
    ): Promise<void> {
        const bid = await this.clientBid(clientId, bidId, session);
        if (to === "shortlisted") {
            if (isExpired(bid.validUntil, new Date())) {
                throw new ConflictError("This bid has expired. Ask the agency to revise it first.");
            }
            // Touching the project first makes two concurrent shortlists on it conflict, so the cap holds.
            await ProjectModel.updateOne(
                { _id: bid.projectId },
                { $inc: { shortlistRev: 1 } },
                { session },
            ).exec();
            const held = await BidModel.countDocuments({
                projectId: bid.projectId,
                status: "shortlisted",
                ...stillValid(new Date()),
            }).session(session);
            if (held >= shortlist_limit) {
                throw new ConflictError(
                    `You can shortlist at most ${shortlist_limit} bids. Reject or hire one first.`,
                );
            }
        }
        const res = await BidModel.updateOne(
            { _id: bid._id, status: { $in: from } },
            { $set: { status: to } },
            { session },
        ).exec();
        if (res.matchedCount === 0) throw new ConflictError("That bid cannot be changed any more.");
        await queueNotice(
            {
                userId: bid.agencyId.toString(),
                kind: `market.bid_${to}`,
                title:
                    to === "shortlisted" ? "Your bid was shortlisted" : "Your bid was not chosen",
                subtitle: "Open your bids to see where it stands.",
                key: `bid:${bid._id.toString()}:${to}`,
            },
            session,
        );
    }

    private async clientBid(clientId: string, bidId: string, session: ClientSession) {
        const bid = await BidModel.findById(oid(bidId)).session(session).exec();
        const owned = bid
            ? await ProjectModel.exists({ _id: bid.projectId, clientId: oid(clientId) }).session(
                  session,
              )
            : null;
        if (!bid || !owned) throw new NotFoundError("That bid does not exist.");
        return bid;
    }

    /** A brief that is not yours does not exist, the same as a wrong project id. */
    private async ownBrief(clientId: string, briefId: string, session: ClientSession) {
        const found = await BriefModel.exists({
            _id: oid(briefId, "That brief"),
            userId: oid(clientId),
        }).session(session);
        if (!found) throw new NotFoundError("That brief does not exist.");
    }

    private async ownProject(clientId: string, id: string, session: ClientSession) {
        const project = await ProjectModel.findOne({ _id: oid(id), clientId: oid(clientId) })
            .session(session)
            .exec();
        if (!project) throw new NotFoundError("That project does not exist.");
        return project;
    }

    private async explainMissing(
        clientId: string,
        id: string,
        session: ClientSession,
    ): Promise<never> {
        await this.ownProject(clientId, id, session);
        throw new ConflictError("Only a draft can be edited.");
    }

    private async requireBidder(agencyId: string): Promise<void> {
        const decision = await this.eligibility.canBid(agencyId);
        if (!decision.allowed) {
            throw new PreconditionFailedError(
                `Your agency cannot browse or bid yet: ${decision.reasons.join("; ") || "verification is incomplete"}.`,
            );
        }
    }

    private async bidViews(
        rows: {
            _id: Types.ObjectId;
            projectId: Types.ObjectId;
            agencyId: Types.ObjectId;
            amountMinor: number;
            weeks: number;
            note: string | null;
            leftOut: string[];
            status: string;
            milestones?: { scope: string; sharePercent: number }[];
            deviationBps?: number | null;
            deviationReason?: string | null;
            validUntil?: Date | null;
            version?: number;
            revisions?: unknown[];
            createdAt: Date;
        }[],
        session?: ClientSession,
    ) {
        const now = new Date();
        const [names, projects] = await Promise.all([
            loadNames(
                [],
                rows.map((r) => r.agencyId),
                session,
            ),
            // An agency's own bid list has no project heading of its own, so the title travels with the bid.
            ProjectModel.find({ _id: { $in: rows.map((r) => r.projectId) } })
                .select({ title: 1 })
                .session(session ?? null)
                .lean()
                .exec(),
        ]);
        const titleOf = new Map(projects.map((p) => [p._id.toString(), p.title]));
        return {
            bids: rows.map((r) => ({
                id: r._id.toString(),
                projectId: r.projectId.toString(),
                projectTitle: titleOf.get(r.projectId.toString()) ?? "",
                agencyId: r.agencyId.toString(),
                agency: names.agency(r.agencyId),
                amountMinor: r.amountMinor,
                weeks: r.weeks,
                note: r.note,
                leftOut: r.leftOut,
                status: r.status as never,
                milestones: (r.milestones ?? []).map((m) => ({
                    scope: m.scope,
                    sharePercent: m.sharePercent,
                })),
                deviationBps: r.deviationBps ?? null,
                deviationReason: r.deviationReason ?? null,
                validUntil: r.validUntil?.toISOString() ?? null,
                expired:
                    ["submitted", "shortlisted"].includes(r.status) &&
                    isExpired(r.validUntil ?? null, now),
                version: r.version ?? 1,
                revisionCount: r.revisions?.length ?? 0,
                createdAt: r.createdAt.toISOString(),
            })),
        };
    }

    private async views(
        rows: ProjectDoc[],
        role: "client" | "agency" | "hired_agency",
        session?: ClientSession,
        askerId?: string,
    ) {
        const ids = rows.map((r) => r._id);
        // An agency sees how well it fits each project; the client never sees another agency's score here.
        const asker = role !== "client" && askerId ? oid(askerId) : null;
        const [config, facts] = asker
            ? await Promise.all([
                  this.ranking.config(session),
                  this.ranking.facts([asker], session),
              ])
            : [null, null];
        const askerFacts = asker ? facts?.get(asker.toString()) : undefined;
        const [ndaVersion, signed] = asker
            ? await Promise.all([
                  this.currentNda(session),
                  NdaAcceptanceModel.find({ projectId: { $in: ids }, userId: asker })
                      .select({ projectId: 1 })
                      .session(session ?? null)
                      .lean()
                      .exec(),
              ])
            : [null, []];
        const signedIds = new Set(signed.map((s) => s.projectId.toString()));
        const [counts, milestones, reviews] = await Promise.all([
            BidModel.aggregate<{ _id: Types.ObjectId; n: number }>([
                {
                    $match: {
                        projectId: { $in: ids },
                        $or: [
                            { status: "won" },
                            {
                                status: { $in: ["submitted", "shortlisted"] },
                                ...stillValid(new Date()),
                            },
                        ],
                    },
                },
                { $group: { _id: "$projectId", n: { $sum: 1 } } },
            ])
                .session(session ?? null)
                .exec(),
            MilestoneModel.find({ projectId: { $in: ids } })
                .sort({ number: 1 })
                .session(session ?? null)
                .lean()
                .exec(),
            // Only the client sees the review they sent; an agency reads its reviews on its own profile.
            role === "client"
                ? ReviewModel.find({ projectId: { $in: ids } })
                      .select({ projectId: 1, stars: 1, status: 1, createdAt: 1 })
                      .session(session ?? null)
                      .lean()
                      .exec()
                : [],
        ]);
        const count = new Map(counts.map((c) => [c._id.toString(), c.n]));
        const reviewOf = new Map(reviews.map((r) => [r.projectId.toString(), r]));
        return rows.map((p) => {
            const mine =
                role === "agency" ? [] : milestones.filter((m) => m.projectId.equals(p._id));
            return {
                id: p._id.toString(),
                title: p.title,
                scope: p.scope,
                stack: p.stack ?? [],
                domains: p.domains ?? [],
                desiredWeeks: p.desiredWeeks ?? null,
                briefId: role === "client" ? (p.briefId?.toString() ?? null) : null,
                scopePackNumber: p.scopePackNumber ?? null,
                nda: asker
                    ? {
                          required: ndaVersion !== null,
                          version: ndaVersion,
                          accepted: signedIds.has(p._id.toString()),
                      }
                    : null,
                fit:
                    config && askerFacts
                        ? this.ranking.fit(needsOf(p), askerFacts, null, config).fit
                        : null,
                budgetMinor: p.budgetMinor,
                status: p.status,
                planStatus: p.planStatus,
                hired: p.agencyId !== null,
                postedAt: p.postedAt.toISOString(),
                bidCount: count.get(p._id.toString()) ?? 0,
                review: (() => {
                    const sent = reviewOf.get(p._id.toString());
                    return sent
                        ? {
                              stars: sent.stars,
                              status: sent.status,
                              at: sent.createdAt.toISOString(),
                          }
                        : null;
                })(),
                role,
                milestones: mine.map((m) => ({
                    id: m._id.toString(),
                    number: m.number,
                    scope: m.scope,
                    amountMinor: m.amountMinor,
                    state: m.state,
                    disputed: m.disputed,
                    funded: m.fundId !== null,
                    submittedAt: m.submittedAt?.toISOString() ?? null,
                    dueWeek: m.dueWeek ?? null,
                    revisionCount: m.revisionCount ?? 0,
                    revisionsLeft: Math.max(0, milestone_revision_limit - (m.revisionCount ?? 0)),
                    deliverables: (m.deliverables ?? []).map((d) => ({
                        number: d.number,
                        note: d.note,
                        links: d.links,
                        submittedAt: d.submittedAt.toISOString(),
                        reviewNote: d.reviewNote ?? null,
                    })),
                })),
            };
        });
    }
}

export const marketFlowService = new MarketFlowService();
