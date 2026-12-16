import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    ConflictError,
    NotFoundError,
    PreconditionFailedError,
    ValidationError,
} from "@shared/errors/app.error.js";
import { decodeCursor, encodeCursor, seekCondition } from "@shared/http/pagination.js";
import { findContactInfo } from "@modules/profile/services/contact-info.js";
import {
    eligibilityService,
    type EligibilityService,
} from "@modules/verification/services/eligibility.service.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { loadNames } from "@modules/delivery/services/names.js";
import type { BidStatus } from "@modules/marketplace/marketplace.constants.js";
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
    ) {}

    // ---- client: projects -----------------------------------------------------------------------------------

    public async createDraft(
        clientId: string,
        input: { title: string; scope: string[]; budgetMinor: number },
        session: ClientSession,
    ): Promise<string> {
        assertNoContact({ title: input.title, scope: input.scope });
        const [doc] = await ProjectModel.create(
            [{ ...input, clientId: oid(clientId), status: "draft" }],
            { session },
        );
        return doc!._id.toString();
    }

    public async updateDraft(
        clientId: string,
        id: string,
        input: { title?: string; scope?: string[]; budgetMinor?: number },
        session: ClientSession,
    ): Promise<void> {
        assertNoContact({ title: input.title, scope: input.scope });
        const set = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
        const res = await ProjectModel.updateOne(
            { _id: oid(id), clientId: oid(clientId), status: "draft" },
            { $set: set },
            { session },
        ).exec();
        if (res.matchedCount === 0) await this.explainMissing(clientId, id, session);
    }

    public async publish(clientId: string, id: string, session: ClientSession): Promise<void> {
        const project = await this.ownProject(clientId, id, session);
        if (project.status !== "draft") throw new ConflictError("Only a draft can be published.");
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
            { $set: { status: "published", postedAt: new Date() } },
            { session },
        ).exec();
        if (res.matchedCount === 0) throw new ConflictError("That project was just changed.");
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
        return (await this.views([project], role, session))[0]!;
    }

    // ---- agency: browse and bid ------------------------------------------------------------------------------

    public async browse(agencyId: string, query: PageQuery, session?: ClientSession) {
        await this.requireBidder(agencyId);
        const rows = await ProjectModel.find({
            $and: [{ status: "published", agencyId: null }, ...resume(query.cursor, "postedAt")],
        })
            .sort({ postedAt: -1, _id: -1 })
            .limit(query.limit + 1)
            .session(session ?? null)
            .lean()
            .exec();
        const { page, next } = slice(rows, query.limit, (r) => r.postedAt);
        return { projects: await this.views(page, "agency", session), next };
    }

    public async bid(
        agencyId: string,
        projectId: string,
        input: { amountMinor: number; weeks: number; note?: string; leftOut: string[] },
        session: ClientSession,
    ): Promise<string> {
        await this.requireBidder(agencyId);
        assertNoContact({ note: input.note, leftOut: input.leftOut });
        const project = await ProjectModel.findOne({
            _id: oid(projectId),
            status: "published",
            agencyId: null,
        })
            .session(session)
            .exec();
        if (!project) throw new NotFoundError("That project does not exist.");
        let doc;
        try {
            [doc] = await BidModel.create(
                [
                    {
                        projectId: project._id,
                        agencyId: oid(agencyId),
                        amountMinor: input.amountMinor,
                        weeks: input.weeks,
                        note: input.note ?? null,
                        leftOut: input.leftOut,
                    },
                ],
                { session },
            );
        } catch (error) {
            if ((error as { code?: number }).code === 11000) {
                throw new ConflictError("You already have a bid on this project.");
            }
            throw error;
        }
        if (!doc) throw new ConflictError("The bid could not be created.");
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

    public async withdraw(agencyId: string, bidId: string, session: ClientSession): Promise<void> {
        const res = await BidModel.updateOne(
            { _id: oid(bidId), agencyId: oid(agencyId), status: "submitted" },
            { $set: { status: "withdrawn" } },
            { session },
        ).exec();
        if (res.matchedCount > 0) return;
        const own = await BidModel.exists({ _id: oid(bidId), agencyId: oid(agencyId) }).session(
            session,
        );
        if (!own) throw new NotFoundError("That bid does not exist.");
        throw new ConflictError("Only a bid that has not been shortlisted can be withdrawn.");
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

    public async shortlist(clientId: string, bidId: string, session: ClientSession): Promise<void> {
        await this.decideBid(clientId, bidId, ["submitted"], "shortlisted", session);
    }

    public async reject(clientId: string, bidId: string, session: ClientSession): Promise<void> {
        await this.decideBid(clientId, bidId, ["submitted", "shortlisted"], "rejected", session);
    }

    /** J-05: one transaction sets the winner, rejects the live others, records the agency on the project. */
    public async hire(clientId: string, bidId: string, session: ClientSession): Promise<void> {
        const bid = await this.clientBid(clientId, bidId, session);
        if (!["submitted", "shortlisted"].includes(bid.status)) {
            throw new ConflictError("Only a live bid can be hired.");
        }
        const claimed = await ProjectModel.updateOne(
            { _id: bid.projectId, clientId: oid(clientId), status: "published", agencyId: null },
            { $set: { agencyId: bid.agencyId, hiredAt: new Date() } },
            { session },
        ).exec();
        if (claimed.matchedCount === 0)
            throw new ConflictError("This project already has an agency.");
        await BidModel.updateOne({ _id: bid._id }, { $set: { status: "won" } }, { session }).exec();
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
            createdAt: Date;
        }[],
        session?: ClientSession,
    ) {
        const names = await loadNames(
            [],
            rows.map((r) => r.agencyId),
            session,
        );
        return {
            bids: rows.map((r) => ({
                id: r._id.toString(),
                projectId: r.projectId.toString(),
                agencyId: r.agencyId.toString(),
                agency: names.agency(r.agencyId),
                amountMinor: r.amountMinor,
                weeks: r.weeks,
                note: r.note,
                leftOut: r.leftOut,
                status: r.status as never,
                createdAt: r.createdAt.toISOString(),
            })),
        };
    }

    private async views(
        rows: ProjectDoc[],
        role: "client" | "agency" | "hired_agency",
        session?: ClientSession,
    ) {
        const ids = rows.map((r) => r._id);
        const [counts, milestones] = await Promise.all([
            BidModel.aggregate<{ _id: Types.ObjectId; n: number }>([
                {
                    $match: {
                        projectId: { $in: ids },
                        status: { $in: ["submitted", "shortlisted", "won"] },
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
        ]);
        const count = new Map(counts.map((c) => [c._id.toString(), c.n]));
        return rows.map((p) => {
            const mine =
                role === "agency" ? [] : milestones.filter((m) => m.projectId.equals(p._id));
            return {
                id: p._id.toString(),
                title: p.title,
                scope: p.scope,
                budgetMinor: p.budgetMinor,
                status: p.status,
                planStatus: p.planStatus,
                hired: p.agencyId !== null,
                postedAt: p.postedAt.toISOString(),
                bidCount: count.get(p._id.toString()) ?? 0,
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
                })),
            };
        });
    }
}

export const marketFlowService = new MarketFlowService();
