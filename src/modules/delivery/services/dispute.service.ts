import { decodeCursor, encodeCursor, seekCondition } from "@shared/http/pagination.js";
import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { outboxService } from "@shared/outbox/outbox.service.js";
import {
    ConflictError,
    ForbiddenError,
    InvalidIdError,
    NotFoundError,
} from "@shared/errors/app.error.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import type { DecisionKind, Party } from "@modules/delivery/delivery.constants.js";
import { DisputeModel } from "@modules/delivery/models/dispute.model.js";
import { MilestoneModel, type MilestoneDoc } from "@modules/delivery/models/milestone.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";
import { loadNames } from "@modules/delivery/services/names.js";
import { fileService } from "@modules/media/services/file.service.js";
import { staffNotificationProducer } from "@modules/notifications/staff-notification.producer.js";

const oid = (value: string, what: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError(`${what} is not a valid id.`);
    return new Types.ObjectId(value);
};

const resume = (cursor: string | undefined, field: string): Record<string, unknown> => {
    if (!cursor) return {};
    const c = decodeCursor(cursor, ["at", "id"] as const);
    return seekCondition({
        field,
        direction: "desc",
        value: new Date(String(c.at)),
        id: new Types.ObjectId(String(c.id)),
    });
};

/**
 * Disputes (D-04…D-09). A decision writes the decision and emits the `dispute.decided` command for P8. It moves no
 * money and writes no ledger entry (X-FIN-03). Opening freezes the milestone; deciding unfreezes it with a label.
 */
export class DisputeService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async snapshot(session?: ClientSession, cursor?: string) {
        const sx = session ?? null;
        const found = await DisputeModel.find(resume(cursor, "openedAt"))
            .sort({ openedAt: -1, _id: -1 })
            .limit(201)
            .session(sx)
            .lean()
            .exec();
        const rows = found.slice(0, 200);
        const last = rows[rows.length - 1];
        const next =
            found.length > 200 && last
                ? encodeCursor({ at: last.openedAt.toISOString(), id: last._id.toString() })
                : null;
        const milestones = await MilestoneModel.find({
            _id: { $in: rows.map((r) => r.milestoneId) },
        })
            .session(sx)
            .lean()
            .exec();
        const projects = await ProjectModel.find({ _id: { $in: rows.map((r) => r.projectId) } })
            .session(sx)
            .lean()
            .exec();
        const staffIds = rows
            .flatMap((r) => [r.ask?.byId, r.outcome?.byId])
            .filter(Boolean) as Types.ObjectId[];
        const staff = await StaffModel.find({ _id: { $in: staffIds } })
            .select({ name: 1, email: 1 })
            .session(sx)
            .lean()
            .exec();
        const staffName = new Map(staff.map((s) => [s._id.toString(), s.name ?? s.email]));
        const milestone = new Map(milestones.map((m) => [m._id.toString(), m]));
        const project = new Map(projects.map((p) => [p._id.toString(), p]));
        const names = await loadNames(
            projects.map((p) => p.clientId),
            projects.map((p) => p.agencyId),
            session,
        );
        return {
            next,
            disputes: rows.map((d) => {
                const m = milestone.get(d.milestoneId.toString());
                const p = project.get(d.projectId.toString());
                return {
                    id: d._id.toString(),
                    fundId: m?.fundId ?? null,
                    project: p?.title ?? "Project",
                    milestone: m?.number ?? 0,
                    scope: m?.scope ?? "",
                    client: names.user(p?.clientId),
                    agency: names.agency(p?.agencyId),
                    amountMinor: m?.amountMinor ?? 0,
                    via: m?.via ?? null,
                    fundedAt: m?.fundedAt?.toISOString() ?? null,
                    submittedAt: m?.submittedAt?.toISOString() ?? null,
                    openedAt: d.openedAt.toISOString(),
                    openedBy: d.openedBy,
                    status: d.status,
                    title: d.title,
                    clientStatement: d.clientStatement,
                    agencyStatement: d.agencyStatement,
                    lockedScope: d.lockedScope,
                    evidence: d.evidence.map((e) => ({ party: e.party, file: e.name })),
                    ask: d.ask
                        ? {
                              who: d.ask.who,
                              text: d.ask.text,
                              at: d.ask.at.toISOString(),
                              by: staffName.get(d.ask.byId.toString()) ?? "Staff",
                          }
                        : null,
                    outcome: d.outcome
                        ? {
                              kind: d.outcome.kind,
                              agencyPercent: d.outcome.agencyPercent,
                              by: staffName.get(d.outcome.byId.toString()) ?? "Staff",
                              at: d.outcome.at.toISOString(),
                              reason: d.outcome.reason,
                          }
                        : null,
                };
            }),
        };
    }

    public async ask(
        staff: AuthenticatedStaff,
        id: string,
        who: Party,
        text: string,
        session: ClientSession,
    ) {
        const _id = oid(id, "Dispute");
        const dispute = await this.load(_id, session);
        if (dispute.status === "resolved")
            throw new ConflictError("That dispute is already resolved.");
        if (dispute.ask) throw new ConflictError("A question is already waiting for an answer.");
        const res = await DisputeModel.updateOne(
            { _id, status: { $in: ["open", "info"] }, ask: null },
            {
                $set: {
                    status: "info",
                    ask: { who, text, at: new Date(), byId: new Types.ObjectId(staff.id) },
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That dispute changed. Reload and try again.");
        const party = await this.partyId(dispute.projectId, who, session);
        if (party) {
            await queueNotice(
                {
                    userId: party.toString(),
                    kind: "dispute.question",
                    title: "We have a question about your dispute",
                    subtitle: "Open the dispute to answer.",
                    key: `dispute:${_id.toString()}:ask:${Date.now()}`,
                },
                session,
            );
        }
        await this.audit.record(
            {
                event: "dispute.asked",
                actorId: staff.id,
                targetType: "dispute",
                targetId: _id,
                metadata: { who },
            },
            { session },
        );
        return this.snapshot(session);
    }

    public async decide(
        staff: AuthenticatedStaff,
        id: string,
        input: { kind: DecisionKind; agencyPercent: number; reason: string },
        session: ClientSession,
    ) {
        const _id = oid(id, "Dispute");
        const dispute = await this.load(_id, session);
        if (dispute.status === "resolved")
            throw new ConflictError("That dispute is already resolved.");
        const agencyPercent =
            input.kind === "release" ? 100 : input.kind === "refund" ? 0 : input.agencyPercent;
        const at = new Date();
        const res = await DisputeModel.updateOne(
            { _id, status: { $in: ["open", "info"] } },
            {
                $set: {
                    status: "resolved",
                    ask: null,
                    outcome: {
                        kind: input.kind,
                        agencyPercent,
                        byId: new Types.ObjectId(staff.id),
                        at,
                        reason: input.reason,
                    },
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That dispute was just decided by someone else.");

        const milestone = await MilestoneModel.findById(dispute.milestoneId)
            .session(session)
            .exec();
        const label =
            input.kind === "release"
                ? { state: "approved", result: null }
                : { result: input.kind === "refund" ? "refunded" : "split" };
        await MilestoneModel.updateOne(
            { _id: dispute.milestoneId },
            { $set: { disputed: false, ...label } },
            { session },
        ).exec();

        // X-FIN-03: the command P8 owns. Ids and numbers only; no reason text leaves the audit log.
        await outboxService.enqueue(
            {
                aggregateType: "dispute",
                aggregateId: _id.toString(),
                type: "dispute.decided",
                payload: {
                    disputeId: _id.toString(),
                    milestoneId: dispute.milestoneId.toString(),
                    fundId: milestone?.fundId ?? null,
                    kind: input.kind,
                    agencyPercent,
                },
                dedupeKey: `dispute:${_id.toString()}:decided`,
            },
            { session },
        );
        for (const who of ["client", "agency"] as const) {
            const party = await this.partyId(dispute.projectId, who, session);
            if (party) {
                await queueNotice(
                    {
                        userId: party.toString(),
                        kind: "dispute.decided",
                        title: "Your dispute has a decision",
                        subtitle: "Open the dispute to read it.",
                        key: `dispute:${_id.toString()}:decided:${who}`,
                    },
                    session,
                );
            }
        }
        await this.audit.record(
            {
                event: "dispute.decided",
                actorId: staff.id,
                targetType: "dispute",
                targetId: _id,
                metadata: { kind: input.kind, agencyPercent, reason: input.reason },
            },
            { session },
        );
        return this.snapshot(session);
    }

    /** Customer side (not a route yet): a party opens a dispute on a submitted, funded milestone. */
    public async open(
        input: { milestoneId: string; by: Party; byId: string; title: string; statement: string },
        session: ClientSession,
    ): Promise<string> {
        const milestone = await this.partyMilestone(
            input.milestoneId,
            input.by,
            input.byId,
            session,
        );
        if (milestone.state !== "submitted" || !milestone.fundId) {
            throw new ConflictError("A dispute needs a submitted, funded milestone.");
        }
        return this.record(
            {
                milestone,
                by: input.by,
                byId: input.byId,
                title: input.title,
                statement: input.statement,
            },
            session,
        );
    }

    /**
     * A project cancelled while a milestone was running goes to staff automatically (D6, R4-05): the cancelling party
     * is the opener, and the milestone freezes with its money where it is until staff decide the split.
     */
    public async openForCancellation(
        input: { milestoneId: string; by: Party; byId: string },
        session: ClientSession,
    ): Promise<string> {
        const milestone = await this.partyMilestone(
            input.milestoneId,
            input.by,
            input.byId,
            session,
        );
        if (!milestone.fundId) {
            throw new ConflictError("Only a milestone whose money is held goes to a dispute.");
        }
        const statement = `The project was cancelled while this milestone was ${milestone.state}. ScopeWise staff decide how its held money is split.`;
        return this.record(
            {
                milestone,
                by: input.by,
                byId: input.byId,
                title: `Cancelled project: milestone ${milestone.number}`,
                statement,
            },
            session,
        );
    }

    private async partyMilestone(
        milestoneId: string,
        by: Party,
        byId: string,
        session: ClientSession,
    ) {
        const milestone = await MilestoneModel.findById(oid(milestoneId, "Milestone"))
            .session(session)
            .exec();
        if (!milestone) throw new NotFoundError("That milestone does not exist.");
        const project = await ProjectModel.findById(milestone.projectId).session(session).exec();
        const owner = by === "client" ? project?.clientId : project?.agencyId;
        if (owner?.toString() !== byId || !project) {
            throw new ForbiddenError("You are not a party to this project.");
        }
        return milestone;
    }

    /** Freezes the milestone and writes the dispute in the caller's transaction. */
    private async record(
        input: {
            milestone: MilestoneDoc;
            by: Party;
            byId: string;
            title: string;
            statement: string;
        },
        session: ClientSession,
    ): Promise<string> {
        const { milestone, by, byId } = input;
        const frozen = await MilestoneModel.updateOne(
            { _id: milestone._id, disputed: false },
            { $set: { disputed: true } },
            { session },
        ).exec();
        if (frozen.matchedCount === 0)
            throw new ConflictError("This milestone already has a dispute.");
        const [doc] = await DisputeModel.create(
            [
                {
                    milestoneId: milestone._id,
                    projectId: milestone.projectId,
                    openedBy: by,
                    openedById: new Types.ObjectId(byId),
                    title: input.title,
                    lockedScope: milestone.scope,
                    ...(by === "client"
                        ? { clientStatement: input.statement }
                        : { agencyStatement: input.statement }),
                },
            ],
            { session },
        );
        // M15-T07: the other party hears a dispute was opened, and staff with `moderate` get the bell row that
        // points at the decision screen. Copy is fixed; neither statement text leaves the record.
        const other: Party = by === "client" ? "agency" : "client";
        const party = await this.partyId(milestone.projectId, other, session);
        if (party) {
            await queueNotice(
                {
                    userId: party.toString(),
                    kind: "dispute.opened",
                    title: "A dispute was opened on your project",
                    subtitle: "Open the dispute to read the statement and answer.",
                    key: `dispute:${doc!._id.toString()}:opened:${other}`,
                },
                session,
            );
        }
        await staffNotificationProducer.disputeOpened({ disputeId: doc!._id.toString() }, session);
        return doc!._id.toString();
    }

    /**
     * A party puts a file into the dispute (R5-04). The file was uploaded against the project a moment earlier and
     * now follows the dispute; its name is what the other side and staff see. A decided dispute keeps what it has.
     */
    public async addEvidence(
        userId: string,
        disputeId: string,
        fileId: string,
        session: ClientSession,
    ): Promise<void> {
        const dispute = await this.load(oid(disputeId, "Dispute"), session);
        if (dispute.status === "resolved") {
            throw new ConflictError("A decided dispute keeps its evidence.");
        }
        // The caller's side is whichever party id matches; an outsider is not a party at all.
        const side = await this.partyOf(dispute.projectId, userId, session);
        const file = await fileService.attach(
            {
                fileId,
                ownerId: userId,
                projectId: dispute.projectId,
                resource: { type: "dispute", id: dispute._id },
            },
            session,
        );
        await DisputeModel.updateOne(
            { _id: dispute._id },
            {
                $push: {
                    evidence: {
                        party: side,
                        name: file.filename,
                        mediaId: new Types.ObjectId(file.id),
                    },
                },
            },
            { session },
        ).exec();
    }

    /** Customer side: the asked party answers; the dispute returns to `open`. */
    public async answer(
        userId: string,
        id: string,
        text: string,
        session: ClientSession,
    ): Promise<void> {
        const dispute = await this.load(oid(id, "Dispute"), session);
        if (!dispute.ask) throw new ConflictError("No question is waiting.");
        const expected = await this.partyId(dispute.projectId, dispute.ask.who, session);
        if (expected?.toString() !== userId)
            throw new ForbiddenError("This question is for the other party.");
        const field = dispute.ask.who === "client" ? "clientStatement" : "agencyStatement";
        await DisputeModel.updateOne(
            { _id: dispute._id, status: "info" },
            { $set: { status: "open", ask: null, [field]: text } },
            { session },
        ).exec();
    }

    private async load(_id: Types.ObjectId, session: ClientSession) {
        const doc = await DisputeModel.findById(_id).session(session).exec();
        if (!doc) throw new NotFoundError("That dispute does not exist.");
        return doc;
    }

    /** Which side of the project this user is; an outsider learns nothing (J-12). */
    private async partyOf(
        projectId: Types.ObjectId,
        userId: string,
        session: ClientSession,
    ): Promise<Party> {
        const project = await ProjectModel.findById(projectId).session(session).lean().exec();
        const clientSide = project?.clientId.toString() === userId;
        const agencySide = project?.agencyId?.toString() === userId;
        if (!project || (!clientSide && !agencySide)) {
            throw new NotFoundError("That dispute does not exist.");
        }
        return clientSide ? "client" : "agency";
    }

    private async partyId(projectId: Types.ObjectId, who: Party, session: ClientSession) {
        const project = await ProjectModel.findById(projectId).session(session).exec();
        return who === "client" ? project?.clientId : project?.agencyId;
    }
}

export const disputeService = new DisputeService();
