import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ConflictError, InvalidIdError, NotFoundError } from "@shared/errors/app.error.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { userModerationService } from "@modules/user-auth/services/user-moderation.service.js";
import {
    hideable_bid_statuses,
    snapshot_limit,
    type ProjectStatus,
    type FlagAction,
    type HideReason,
} from "@modules/marketplace/marketplace.constants.js";
import { ReviewModel } from "@modules/delivery/models/review.model.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { FlagModel, type FlagDoc } from "@modules/marketplace/models/flag.model.js";
import { NdaAcceptanceModel } from "@modules/marketplace/models/nda-acceptance.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { MessageModel } from "@modules/messaging/models/message.model.js";
import { loadNames } from "@modules/delivery/services/names.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";

const oid = (value: string, what: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError(`${what} is not a valid id.`);
    return new Types.ObjectId(value);
};

type Meta = Record<string, string | number | boolean | null>;

/**
 * Marketplace moderation (P6, M-01…M-03, M-06, M-07). Reversible actions (hold, hide) remember where they came
 * from; final ones (remove, resolved flag) do not. Every change is a guarded update on the expected status, so two
 * staff members acting at once cannot both win, and it writes its audit event in the same transaction.
 */
export class MarketplaceModerationService {
    constructor(private readonly audit: AuditService = auditService) {}

    // ---- read -----------------------------------------------------------------------------------------------

    public async snapshot(session?: ClientSession) {
        const sx = session ?? null;
        const [projects, bids, flags, ndas, reviews] = await Promise.all([
            ProjectModel.find()
                .sort({ postedAt: -1, _id: -1 })
                .limit(snapshot_limit + 1)
                .session(sx)
                .lean()
                .exec(),
            BidModel.find()
                .sort({ createdAt: -1, _id: -1 })
                .limit(snapshot_limit + 1)
                .session(sx)
                .lean()
                .exec(),
            FlagModel.find()
                .sort({ status: -1, createdAt: -1 })
                .limit(snapshot_limit + 1)
                .session(sx)
                .lean()
                .exec(),
            NdaAcceptanceModel.find()
                .sort({ acceptedAt: -1 })
                .limit(snapshot_limit + 1)
                .session(sx)
                .lean()
                .exec(),
            ReviewModel.find()
                .sort({ createdAt: -1, _id: -1 })
                .limit(snapshot_limit + 1)
                .session(sx)
                .lean()
                .exec(),
        ]);
        const truncated = [projects, bids, flags, ndas, reviews].some(
            (rows) => rows.length > snapshot_limit,
        );
        const cut = <T>(rows: T[]): T[] => rows.slice(0, snapshot_limit);

        const userIds = new Set<string>();
        const agencyIds = new Set<string>();
        for (const p of cut(projects)) userIds.add(p.clientId.toString());
        for (const n of cut(ndas)) userIds.add(n.userId.toString());
        for (const r of cut(reviews)) {
            userIds.add(r.clientId.toString());
            agencyIds.add(r.agencyId.toString());
        }
        for (const b of cut(bids)) agencyIds.add(b.agencyId.toString());
        for (const f of cut(flags)) agencyIds.add(f.agencyId.toString());

        const [users, agencies, strikeRows] = await Promise.all([
            UserModel.find({ _id: { $in: [...userIds].map((i) => new Types.ObjectId(i)) } })
                .select({ name: 1 })
                .session(sx)
                .lean()
                .exec(),
            AgencyProfileModel.find({
                userId: { $in: [...agencyIds].map((i) => new Types.ObjectId(i)) },
            })
                .select({ userId: 1, agencyName: 1 })
                .session(sx)
                .lean()
                .exec(),
            FlagModel.aggregate<{ _id: Types.ObjectId; n: number }>([
                { $match: { status: "resolved", action: { $in: ["warn", "suspend"] } } },
                { $group: { _id: "$agencyId", n: { $sum: 1 } } },
            ])
                .session(sx)
                .exec(),
        ]);
        const userName = new Map(users.map((u) => [u._id.toString(), u.name]));
        const agencyName = new Map(agencies.map((a) => [a.userId.toString(), a.agencyName]));
        const strikes = new Map(strikeRows.map((r) => [r._id.toString(), r.n]));
        const projectTitle = new Map(projects.map((p) => [p._id.toString(), p.title]));
        const nameOfAgency = (id: Types.ObjectId): string =>
            agencyName.get(id.toString()) ?? "Unnamed agency";

        return {
            flags: cut(flags).map((f) => ({
                id: f._id.toString(),
                kind: f.kind,
                severity: f.severity,
                agency: nameOfAgency(f.agencyId),
                agencyId: f.agencyId.toString(),
                location: f.location,
                text: f.text,
                at: f.createdAt.toISOString(),
                status: f.status,
                strikes: strikes.get(f.agencyId.toString()) ?? 0,
                projectId: f.projectId?.toString() ?? null,
                resolution: f.action,
            })),
            projects: cut(projects).map((p) => ({
                id: p._id.toString(),
                title: p.title,
                client: userName.get(p.clientId.toString()) ?? "Unknown client",
                budgetMinor: p.budgetMinor,
                status: p.status,
                postedAt: p.postedAt.toISOString(),
                reason: p.moderationReason,
                scope: p.scope,
            })),
            bids: cut(bids).map((b) => ({
                id: b._id.toString(),
                projectId: b.projectId.toString(),
                agency: nameOfAgency(b.agencyId),
                amountMinor: b.amountMinor,
                weeks: b.weeks,
                fit: b.fit,
                at: b.createdAt.toISOString(),
                status: b.status,
                note: b.note,
                leftOut: b.leftOut,
                hideReason: b.hideReason,
                previousStatus: b.previousStatus,
            })),
            ndas: cut(ndas).map((n) => ({
                id: n._id.toString(),
                project: projectTitle.get(n.projectId.toString()) ?? "Project",
                party: userName.get(n.userId.toString()) ?? "Unknown",
                acceptedBy: userName.get(n.userId.toString()) ?? "Unknown",
                version: n.version,
                at: n.acceptedAt.toISOString(),
            })),
            reviews: cut(reviews).map((r) => ({
                id: r._id.toString(),
                agency: nameOfAgency(r.agencyId),
                client: userName.get(r.clientId.toString()) ?? "Unknown client",
                stars: r.stars,
                text: r.text,
                at: r.createdAt.toISOString(),
                status: r.status,
            })),
            truncated,
        };
    }

    // ---- projects (M-01) -----------------------------------------------------------------------------------

    public async holdProject(
        staff: AuthenticatedStaff,
        id: string,
        reason: string,
        session: ClientSession,
    ) {
        const _id = oid(id, "Project");
        const project = await this.project(_id, session);
        if (project.status !== "published") {
            throw new ConflictError("Only a published project can be put on hold.");
        }
        await this.moveProject(
            _id,
            "published",
            { status: "held", heldFrom: "published", moderationReason: reason },
            session,
        );
        await this.record(
            "marketplace.project_held",
            staff,
            "project",
            _id,
            { from: "published", reason },
            project.title,
            session,
        );
        await queueNotice(
            {
                userId: project.clientId.toString(),
                kind: "marketplace.project_held",
                title: "Your project is on hold",
                subtitle: "It is hidden from agencies while we review it.",
                key: `project:${_id.toString()}:held:${Date.now()}`,
            },
            session,
        );
        return this.snapshot(session);
    }

    public async releaseProject(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const _id = oid(id, "Project");
        const project = await this.project(_id, session);
        if (project.status !== "held")
            throw new ConflictError("Only a held project can be released.");
        const to = project.heldFrom ?? "published";
        await this.moveProject(
            _id,
            "held",
            { status: to, heldFrom: null, moderationReason: null },
            session,
        );
        await this.record(
            "marketplace.project_released",
            staff,
            "project",
            _id,
            { to },
            project.title,
            session,
        );
        await queueNotice(
            {
                userId: project.clientId.toString(),
                kind: "marketplace.project_released",
                title: "Your project is live again",
                subtitle: "The hold was lifted.",
                key: `project:${_id.toString()}:released:${Date.now()}`,
            },
            session,
        );
        return this.snapshot(session);
    }

    public async removeProject(
        staff: AuthenticatedStaff,
        id: string,
        reason: string,
        session: ClientSession,
    ) {
        const _id = oid(id, "Project");
        const project = await this.project(_id, session);
        if (project.status !== "published" && project.status !== "held") {
            throw new ConflictError("Only a published or held project can be removed.");
        }
        if (await BidModel.exists({ projectId: _id, status: "won" }).session(session)) {
            throw new ConflictError(
                "This project has a won bid. Take it to a dispute instead (P7).",
            );
        }
        await this.moveProject(
            _id,
            project.status,
            { status: "removed", heldFrom: null, moderationReason: reason },
            session,
        );
        const closed = await BidModel.updateMany(
            { projectId: _id, status: { $in: ["submitted", "shortlisted", "hidden"] } },
            { $set: { status: "rejected" } },
            { session },
        ).exec();
        await this.record(
            "marketplace.project_removed",
            staff,
            "project",
            _id,
            { from: project.status, reason, closedBids: closed.modifiedCount },
            project.title,
            session,
        );
        await queueNotice(
            {
                userId: project.clientId.toString(),
                kind: "marketplace.project_removed",
                title: "Your project was removed",
                subtitle: "It broke the marketplace rules. Contact support if you disagree.",
                key: `project:${_id.toString()}:removed`,
            },
            session,
        );
        return this.snapshot(session);
    }

    // ---- bids (M-02) ---------------------------------------------------------------------------------------

    public async hideBid(
        staff: AuthenticatedStaff,
        id: string,
        reason: HideReason,
        session: ClientSession,
    ) {
        const _id = oid(id, "Bid");
        const bid = await this.bid(_id, session);
        if (!hideable_bid_statuses.includes(bid.status)) {
            throw new ConflictError(
                bid.status === "won"
                    ? "A won bid cannot be hidden here. Use a dispute (P7)."
                    : "Only a submitted or shortlisted bid can be hidden.",
            );
        }
        const res = await BidModel.updateOne(
            { _id, status: bid.status },
            { $set: { status: "hidden", previousStatus: bid.status, hideReason: reason } },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That bid changed. Reload and try again.");
        await this.record(
            "marketplace.bid_hidden",
            staff,
            "bid",
            _id,
            { from: bid.status, reason },
            undefined,
            session,
        );
        await queueNotice(
            {
                userId: bid.agencyId.toString(),
                kind: "marketplace.bid_hidden",
                title: "One of your bids was hidden",
                subtitle: "Clients cannot see it while we review it.",
                key: `bid:${_id.toString()}:hidden:${Date.now()}`,
            },
            session,
        );
        return this.snapshot(session);
    }

    public async restoreBid(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const _id = oid(id, "Bid");
        const bid = await this.bid(_id, session);
        if (bid.status !== "hidden") throw new ConflictError("Only a hidden bid can be restored.");
        const to = bid.previousStatus ?? "submitted";
        const res = await BidModel.updateOne(
            { _id, status: "hidden" },
            { $set: { status: to, previousStatus: null, hideReason: null } },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That bid changed. Reload and try again.");
        await this.record(
            "marketplace.bid_restored",
            staff,
            "bid",
            _id,
            { to },
            undefined,
            session,
        );
        await queueNotice(
            {
                userId: bid.agencyId.toString(),
                kind: "marketplace.bid_restored",
                title: "Your bid is visible again",
                subtitle: "The review is finished.",
                key: `bid:${_id.toString()}:restored:${Date.now()}`,
            },
            session,
        );
        return this.snapshot(session);
    }

    /** Final. A bid must be hidden first, so the reason is already on record (M-02). */
    public async removeBid(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const _id = oid(id, "Bid");
        const bid = await this.bid(_id, session);
        if (bid.status !== "hidden") {
            throw new ConflictError("Hide the bid first, with a reason, then remove it.");
        }
        const res = await BidModel.updateOne(
            { _id, status: "hidden" },
            { $set: { status: "removed" } },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That bid changed. Reload and try again.");
        await this.record(
            "marketplace.bid_removed",
            staff,
            "bid",
            _id,
            { reason: bid.hideReason ?? "Other" },
            undefined,
            session,
        );
        await queueNotice(
            {
                userId: bid.agencyId.toString(),
                kind: "marketplace.bid_removed",
                title: "One of your bids was removed",
                subtitle: "It broke the marketplace rules.",
                key: `bid:${_id.toString()}:removed`,
            },
            session,
        );
        return this.snapshot(session);
    }

    /**
     * X-MSG-01: staff may read a conversation only when a moderation flag points at it, and every read is audited.
     * The read is scoped to the flag's own project + agency, so it can never open an unrelated thread. No file URL
     * is returned (names and sizes only), and the audit event records ids/counts, never the message text.
     */
    public async flagThread(staff: AuthenticatedStaff, flagId: string) {
        const _id = oid(flagId, "Flag");
        const flag = await FlagModel.findById(_id).lean().exec();
        if (!flag) throw new NotFoundError("That flag does not exist.");
        if (!flag.projectId) throw new NotFoundError("This flag has no conversation to read.");
        const project = await ProjectModel.findById(flag.projectId)
            .select({ clientId: 1, title: 1 })
            .lean()
            .exec();
        if (!project) throw new NotFoundError("That project does not exist.");
        const rows = await MessageModel.find({ projectId: flag.projectId, agencyId: flag.agencyId })
            .sort({ createdAt: 1, _id: 1 })
            .limit(200)
            .lean()
            .exec();
        const names = await loadNames([project.clientId], [flag.agencyId]);
        await this.audit.record({
            event: "marketplace.thread_viewed",
            actorId: staff.id,
            targetType: "flag",
            targetId: flag._id,
            metadata: {
                flagId: flag._id.toString(),
                projectId: flag.projectId.toString(),
                messageCount: rows.length,
            },
        });
        return {
            flagId: flag._id.toString(),
            projectId: flag.projectId.toString(),
            project: project.title,
            client: names.user(project.clientId),
            agencyId: flag.agencyId.toString(),
            agency: names.agency(flag.agencyId),
            messages: rows.map((m) => ({
                id: m._id.toString(),
                from: m.senderId.equals(project.clientId)
                    ? ("client" as const)
                    : m.senderId.equals(flag.agencyId)
                      ? ("agency" as const)
                      : ("other" as const),
                text: m.text,
                at: m.createdAt.toISOString(),
                files: (m.files ?? []).map((f) => ({ filename: f.filename, bytes: f.bytes })),
            })),
        };
    }

    // ---- flags (M-03) --------------------------------------------------------------------------------------

    public async resolveFlag(
        staff: AuthenticatedStaff,
        id: string,
        action: FlagAction,
        reason: string | undefined,
        session: ClientSession,
    ) {
        const _id = oid(id, "Flag");
        const flag = await FlagModel.findById(_id).session(session).exec();
        if (!flag) throw new NotFoundError("That flag does not exist.");
        if (flag.status === "resolved") throw new ConflictError("That flag is already resolved.");

        const res = await FlagModel.updateOne(
            { _id, status: "open" },
            {
                $set: {
                    status: "resolved",
                    action,
                    resolvedBy: new Types.ObjectId(staff.id),
                    resolvedAt: new Date(),
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That flag was just resolved by someone else.");

        const note = reason ?? `Marketplace flag: ${flag.kind}`;
        if (action === "suspend") {
            await userModerationService.suspendWithin(
                staff,
                flag.agencyId.toString(),
                note,
                session,
            );
        }
        const strikes =
            action === "dismiss"
                ? 0
                : await FlagModel.countDocuments({
                      agencyId: flag.agencyId,
                      status: "resolved",
                      action: { $in: ["warn", "suspend"] },
                  }).session(session);
        await this.record(
            "marketplace.flag_resolved",
            staff,
            "flag",
            _id,
            { action, strikes, reason: note },
            undefined,
            session,
        );
        if (action === "warn") {
            await queueNotice(
                {
                    userId: flag.agencyId.toString(),
                    kind: "marketplace.warning",
                    title: "You received a warning",
                    subtitle: "A bid or message broke the marketplace rules.",
                    key: `flag:${_id.toString()}:warn`,
                },
                session,
            );
        }
        return this.snapshot(session);
    }

    /** Raised by the server's filters (contact, price, duplicate). Not exposed as a route. */
    public async raiseFlag(
        input: Pick<FlagDoc, "kind" | "severity" | "agencyId" | "location" | "text"> & {
            projectId?: Types.ObjectId;
            bidId?: Types.ObjectId;
        },
        session?: ClientSession,
    ): Promise<string> {
        const [doc] = await FlagModel.create([{ ...input }], session ? { session } : undefined);
        return doc!._id.toString();
    }

    // ---- helpers -------------------------------------------------------------------------------------------

    private async project(_id: Types.ObjectId, session: ClientSession) {
        const doc = await ProjectModel.findById(_id).session(session).exec();
        if (!doc) throw new NotFoundError("That project does not exist.");
        return doc;
    }

    private async bid(_id: Types.ObjectId, session: ClientSession) {
        const doc = await BidModel.findById(_id).session(session).exec();
        if (!doc) throw new NotFoundError("That bid does not exist.");
        return doc;
    }

    private async moveProject(
        _id: Types.ObjectId,
        expected: ProjectStatus,
        set: Record<string, unknown>,
        session: ClientSession,
    ): Promise<void> {
        const res = await ProjectModel.updateOne(
            { _id, status: expected },
            { $set: set },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That project changed. Reload and try again.");
    }

    private async record(
        event:
            | "marketplace.project_held"
            | "marketplace.project_released"
            | "marketplace.project_removed"
            | "marketplace.bid_hidden"
            | "marketplace.bid_restored"
            | "marketplace.bid_removed"
            | "marketplace.flag_resolved",
        staff: AuthenticatedStaff,
        targetType: "project" | "bid" | "flag",
        targetId: Types.ObjectId,
        metadata: Meta,
        title: string | undefined,
        session: ClientSession,
    ): Promise<void> {
        await this.audit.record(
            {
                event,
                actorId: staff.id,
                targetType,
                targetId,
                metadata,
                ...(title && { targetSnapshot: { title } }),
            },
            { session },
        );
    }
}

export const marketplaceModerationService = new MarketplaceModerationService();
