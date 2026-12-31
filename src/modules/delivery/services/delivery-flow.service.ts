import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    ConflictError,
    ForbiddenError,
    NotFoundError,
    PreconditionFailedError,
    ValidationError,
} from "@shared/errors/app.error.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import {
    assertNoContact,
    marketFlowService,
} from "@modules/marketplace/services/market-flow.service.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { moneyService, type MoneyService } from "@modules/money/services/money.service.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { ChangeRequestModel } from "@modules/delivery/models/change-request.model.js";
import { changeRequestService } from "@modules/delivery/services/change-request.service.js";
import { DisputeModel } from "@modules/delivery/models/dispute.model.js";
import { disputeService } from "@modules/delivery/services/dispute.service.js";
import { reviewModerationService } from "@modules/delivery/services/review-moderation.service.js";
import { ProjectActivityModel } from "@modules/delivery/models/project-activity.model.js";
import { recordActivity } from "@modules/delivery/services/activity.js";
import { agreementService } from "@modules/delivery/services/agreement.service.js";
import { milestone_revision_limit, type Party } from "@modules/delivery/delivery.constants.js";

const oid = (value: string, what = "That record"): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new NotFoundError(`${what} does not exist.`);
    return new Types.ObjectId(value);
};

/**
 * The hired agency and the client moving a project through plan, delivery and review (P10 J-06…J-09). Each command
 * names the caller's side; anyone else gets a 404 (J-12). Money is never moved here except by the existing release.
 */
export class DeliveryFlowService {
    constructor(
        private readonly audit: AuditService = auditService,
        private readonly money: MoneyService = moneyService,
    ) {}

    // ---- plan -------------------------------------------------------------------------------------------------

    /** J-06: the hired agency proposes 1–10 milestones that add up to the won bid. It can be redone until accepted. */
    public async proposePlan(
        agencyId: string,
        projectId: string,
        plan: { scope: string; amountMinor: number; dueWeek?: number | null }[],
        session: ClientSession,
    ): Promise<void> {
        const project = await ProjectModel.findOne({ _id: oid(projectId), agencyId: oid(agencyId) })
            .session(session)
            .exec();
        if (!project) throw new NotFoundError("That project does not exist.");
        if (project.planStatus === "accepted") {
            throw new ConflictError("The plan is accepted. Changes go through a change request.");
        }
        assertNoContact({ scope: plan.map((m) => m.scope) });
        const won = await BidModel.findOne({ projectId: project._id, status: "won" })
            .session(session)
            .exec();
        if (!won) throw new ConflictError("There is no winning bid for this project.");
        const total = plan.reduce((sum, m) => sum + m.amountMinor, 0);
        if (total !== won.amountMinor) {
            throw new ValidationError(
                [
                    {
                        field: "milestones",
                        message: `The milestone amounts add up to ${total}, but the agreed bid is ${won.amountMinor}.`,
                    },
                ],
                "The plan does not match the agreed bid.",
            );
        }
        await MilestoneModel.deleteMany(
            { projectId: project._id, state: "planned" },
            { session },
        ).exec();
        await MilestoneModel.insertMany(
            plan.map((m, index) => ({
                projectId: project._id,
                number: index + 1,
                scope: m.scope,
                amountMinor: m.amountMinor,
                dueWeek: m.dueWeek ?? null,
                state: "planned",
            })),
            { session },
        );
        await ProjectModel.updateOne(
            { _id: project._id },
            { $set: { planStatus: "proposed" } },
            { session },
        ).exec();
        await recordActivity(session, {
            projectId: project._id,
            actor: "agency",
            kind: "plan_proposed",
            text: `The agency proposed a plan with ${plan.length} milestone${plan.length === 1 ? "" : "s"}.`,
        });
        await queueNotice(
            {
                userId: project.clientId.toString(),
                kind: "market.plan_proposed",
                title: "A milestone plan is waiting for you",
                subtitle: "Review it and accept it to start the work.",
                key: `project:${project._id.toString()}:plan:${Date.now()}`,
            },
            session,
        );
    }

    /** The client accepts the plan once; milestone 1 starts. */
    public async acceptPlan(
        clientId: string,
        projectId: string,
        session: ClientSession,
    ): Promise<void> {
        const project = await ProjectModel.findOne({ _id: oid(projectId), clientId: oid(clientId) })
            .session(session)
            .exec();
        if (!project?.agencyId) throw new NotFoundError("That project does not exist.");
        const res = await ProjectModel.updateOne(
            { _id: project._id, planStatus: "proposed" },
            { $set: { planStatus: "accepted" } },
            { session },
        ).exec();
        if (res.matchedCount === 0) throw new ConflictError("There is no proposed plan to accept.");
        await MilestoneModel.updateOne(
            { projectId: project._id, number: 1, state: "planned" },
            { $set: { state: "in_progress" } },
            { session },
        ).exec();
        const milestones = await MilestoneModel.find({ projectId: project._id })
            .session(session)
            .lean()
            .exec();
        await this.audit.record(
            {
                event: "market.plan_accepted",
                actorId: clientId,
                targetType: "project",
                targetId: project._id,
                metadata: {
                    milestones: milestones.length,
                    totalMinor: milestones.reduce((s, m) => s + m.amountMinor, 0),
                },
            },
            { session },
        );
        await recordActivity(session, {
            projectId: project._id,
            actor: "client",
            kind: "plan_accepted",
            text: "The client accepted the plan. The first milestone can start.",
        });
        await queueNotice(
            {
                userId: project.agencyId.toString(),
                kind: "market.plan_accepted",
                title: "Your milestone plan was accepted",
                subtitle: "The first milestone is ready to start once it is funded.",
                key: `project:${project._id.toString()}:plan-accepted`,
            },
            session,
        );
        // The accepted plan is what the agreement is written from: version 1, or the next version after a change.
        await agreementService.createVersion(project._id.toString(), session);
    }

    // ---- delivery ---------------------------------------------------------------------------------------------

    /** J-08: submit needs a funded milestone; with no payment partner nothing can be funded, so this waits (412). */
    public async submit(
        agencyId: string,
        milestoneId: string,
        note: string,
        links: readonly string[],
        session: ClientSession,
    ): Promise<void> {
        const { milestone, project } = await this.milestoneOf(
            milestoneId,
            "agency",
            agencyId,
            session,
        );
        if (milestone.disputed) throw new ConflictError("This milestone is frozen by a dispute.");
        if (milestone.fundId === null) {
            throw new PreconditionFailedError(
                "This milestone is waiting for the client's payment to be held by the payment partner.",
            );
        }
        // The note is free text, so it keeps the same contact filter as every other note. The links are not filtered:
        // they are a named part of the delivery record (R4-03), and D8's block is about contact before a connection.
        assertNoContact({ note });
        const submittedAt = new Date();
        const res = await MilestoneModel.updateOne(
            {
                _id: milestone._id,
                state: { $in: ["in_progress", "changes_requested"] },
                disputed: false,
            },
            {
                $set: {
                    state: "submitted",
                    submittedAt,
                    deliveryNote: note,
                    changesNote: null,
                },
                // Every submission is kept, numbered, so a later round never overwrites an earlier one (R4-03).
                $push: {
                    deliverables: {
                        number: milestone.deliverables.length + 1,
                        note,
                        links: [...links],
                        submittedAt,
                        reviewNote: null,
                    },
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("Only the current milestone can be submitted.");
        await recordActivity(session, {
            projectId: project._id,
            actor: "agency",
            kind: "milestone_submitted",
            text: `Milestone ${milestone.number} was submitted for review.`,
            refId: milestone._id.toString(),
        });
        await queueNotice(
            {
                userId: project.clientId.toString(),
                kind: "market.milestone_submitted",
                title: "A milestone was submitted for your review",
                subtitle:
                    "Approve it or ask for changes. It is released automatically after 14 days.",
                key: `milestone:${milestone._id.toString()}:submitted:${Date.now()}`,
            },
            session,
        );
    }

    /** The client approves: the existing P8 release moves the money, then the next milestone starts. */
    public async approve(
        clientId: string,
        milestoneId: string,
        session: ClientSession,
    ): Promise<void> {
        const { milestone } = await this.milestoneOf(milestoneId, "client", clientId, session);
        const fund = await FundModel.findOne({ milestoneId: milestone._id })
            .session(session)
            .exec();
        if (!fund)
            throw new PreconditionFailedError("This milestone has no held payment to release.");
        await this.money.releaseByClient(clientId, fund._id.toString(), session);
    }

    /**
     * The client sends a submission back (D6). A milestone allows two revisions in its whole life; the third
     * request is refused with a pointer to a priced change request, which only the agency can raise a plan for.
     */
    public async requestChanges(
        clientId: string,
        milestoneId: string,
        note: string,
        session: ClientSession,
    ): Promise<void> {
        const { milestone, project } = await this.milestoneOf(
            milestoneId,
            "client",
            clientId,
            session,
        );
        assertNoContact({ note });
        if (milestone.revisionCount >= milestone_revision_limit) {
            throw new ConflictError(
                `This milestone has used its ${milestone_revision_limit} revisions. Raise a change request instead: a new request is priced and the agency approves it.`,
            );
        }
        const last = milestone.deliverables.length;
        const res = await MilestoneModel.updateOne(
            { _id: milestone._id, state: "submitted", disputed: false },
            {
                $set: {
                    state: "changes_requested",
                    changesNote: note,
                    // Keep the note with the submission it answers.
                    ...(last > 0 && { [`deliverables.${last - 1}.reviewNote`]: note }),
                },
                $inc: { revisionCount: 1 },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("Only a submitted milestone can be sent back.");
        await recordActivity(session, {
            projectId: project._id,
            actor: "client",
            kind: "changes_requested",
            text: `The client asked for changes on milestone ${milestone.number}.`,
            refId: milestone._id.toString(),
        });
        await queueNotice(
            {
                userId: project.agencyId?.toString() ?? "",
                kind: "market.changes_requested",
                title: "The client asked for changes",
                subtitle: "Open the milestone to see what needs to change.",
                key: `milestone:${milestone._id.toString()}:changes:${Date.now()}`,
            },
            session,
        );
    }

    /**
     * The agency moves a milestone's due week while it has not started (D6). A due week is a plan, not a deadline:
     * nothing is refused, approved or released because one passed, so this changes display data only.
     */
    public async setDueWeek(
        agencyId: string,
        milestoneId: string,
        dueWeek: number | null,
        session: ClientSession,
    ): Promise<void> {
        const { milestone } = await this.milestoneOf(milestoneId, "agency", agencyId, session);
        const res = await MilestoneModel.updateOne(
            { _id: milestone._id, state: "planned", disputed: false },
            { $set: { dueWeek } },
            { session },
        ).exec();
        if (res.matchedCount === 0) {
            throw new ConflictError("The due week can only change before the milestone starts.");
        }
    }

    // ---- completion and cancellation (R4-05) ---------------------------------------------------------------

    /**
     * One cancel action for both shapes of project (D6, R4-05). With no agency hired it is the client withdrawing
     * before anyone is chosen, which closes the open bids. With an agency hired either party may cancel: approved
     * milestones stay as they are, a milestone still running whose money is held goes to a ScopeWise dispute that
     * staff decide, and milestones that never started end as `cancelled`. Nothing is released here; money is R6.
     */
    public async cancelProject(
        userId: string,
        projectId: string,
        session: ClientSession,
    ): Promise<{ disputes: number }> {
        const project = await ProjectModel.findById(oid(projectId)).session(session).exec();
        if (!project?.agencyId) {
            await marketFlowService.cancel(userId, projectId, session);
            return { disputes: 0 };
        }
        const party = await this.partyOf(userId, projectId, session);
        const closed = await ProjectModel.updateOne(
            { _id: project._id, status: { $ne: "closed" } },
            { $set: { status: "closed", closedReason: "cancelled" } },
            { session },
        ).exec();
        if (closed.matchedCount === 0) throw new ConflictError("This project is already closed.");
        const milestones = await MilestoneModel.find({ projectId: project._id })
            .sort({ number: 1 })
            .session(session)
            .exec();
        let disputes = 0;
        let ended = 0;
        for (const milestone of milestones) {
            // Finished work is money already released (R6): nothing here touches it.
            if (milestone.state === "approved" || milestone.disputed) continue;
            const running =
                milestone.state === "in_progress" ||
                milestone.state === "submitted" ||
                milestone.state === "changes_requested";
            if (running && milestone.fundId) {
                await disputeService.openForCancellation(
                    { milestoneId: milestone._id.toString(), by: party, byId: userId },
                    session,
                );
                disputes += 1;
                continue;
            }
            const res = await MilestoneModel.updateOne(
                { _id: milestone._id, state: { $nin: ["approved", "cancelled"] }, disputed: false },
                { $set: { state: "cancelled" } },
                { session },
            ).exec();
            if (res.modifiedCount === 1) ended += 1;
        }
        await this.audit.record(
            {
                event: "delivery.project_cancelled",
                actorId: userId,
                targetType: "project",
                targetId: project._id,
                metadata: { by: party, milestones: ended, disputes },
            },
            { session },
        );
        await recordActivity(session, {
            projectId: project._id,
            actor: party,
            kind: "project_cancelled",
            text:
                disputes > 0
                    ? `The ${party} cancelled the project. ${disputes} running milestone${disputes === 1 ? "" : "s"} went to ScopeWise to decide.`
                    : `The ${party} cancelled the project.`,
        });
        const other = party === "client" ? project.agencyId : project.clientId;
        await queueNotice(
            {
                userId: other.toString(),
                kind: "market.project_cancelled",
                title: "The project was cancelled",
                subtitle:
                    disputes > 0
                        ? "One of its milestones is with ScopeWise to decide how the held money is split."
                        : "Open the project to see what it means for the milestones.",
                key: `project:${project._id.toString()}:cancelled`,
            },
            session,
        );
        return { disputes };
    }

    // ---- J-09: the existing services behind customer routes -------------------------------------------------

    public async raiseChange(
        userId: string,
        projectId: string,
        input: { request: string; costMinor: number; weeks: number; mvp?: string },
        session: ClientSession,
    ): Promise<string> {
        const by = await this.partyOf(userId, projectId, session);
        assertNoContact({ request: input.request, mvp: input.mvp });
        const id = await changeRequestService.raise(
            { projectId, by, byId: userId, ...input },
            session,
        );
        await recordActivity(session, {
            projectId: oid(projectId),
            actor: by,
            kind: "change_raised",
            text: `A change request was raised: ${input.request.slice(0, 120)}`,
            refId: id,
        });
        // The other side is the one who has to decide, so they are told once.
        const project = await ProjectModel.findById(oid(projectId))
            .select({ clientId: 1, agencyId: 1 })
            .session(session)
            .lean()
            .exec();
        const waiting = by === "client" ? project?.agencyId : project?.clientId;
        if (waiting) {
            await queueNotice(
                {
                    userId: waiting.toString(),
                    kind: "delivery.change_raised",
                    title: "A change request is waiting for you",
                    subtitle: "Open the project to approve or reject it.",
                    key: `change:${id}:raised`,
                },
                session,
            );
        }
        return id;
    }

    public async decideChange(
        userId: string,
        id: string,
        approve: boolean,
        session: ClientSession,
    ): Promise<void> {
        await this.hideForeign(() => changeRequestService.decide(userId, id, approve, session));
        const request = await ChangeRequestModel.findById(oid(id)).session(session).lean().exec();
        if (request) {
            await recordActivity(session, {
                projectId: request.projectId,
                actor: request.raisedBy === "client" ? "agency" : "client",
                kind: "change_decided",
                text: `A change request was ${approve ? "approved" : "rejected"}.`,
                refId: id,
            });
            // An approved change moves the scope on, so the agreement needs both parties' acceptance again.
            if (approve) {
                await agreementService.createVersion(request.projectId.toString(), session);
            }
            // The side that raised it hears the answer, whichever way it went.
            const project = await ProjectModel.findById(request.projectId)
                .select({ clientId: 1, agencyId: 1 })
                .session(session)
                .lean()
                .exec();
            const raiser = request.raisedBy === "client" ? project?.clientId : project?.agencyId;
            if (raiser) {
                await queueNotice(
                    {
                        userId: raiser.toString(),
                        kind: "delivery.change_decided",
                        title: approve
                            ? "Your change request was approved"
                            : "Your change request was rejected",
                        subtitle: approve
                            ? "The scope and the agreement have moved on."
                            : "Open the project to see the current scope.",
                        key: `change:${id}:decided`,
                    },
                    session,
                );
            }
        }
    }

    /** The project's agreement as the caller's side sees it (R4-02). */
    public async agreement(userId: string, projectId: string) {
        return agreementService.view(userId, projectId);
    }

    public async markAgreementRead(
        userId: string,
        projectId: string,
        session: ClientSession,
    ): Promise<void> {
        await agreementService.markRead(userId, projectId, session);
    }

    public async acceptAgreement(
        userId: string,
        projectId: string,
        ip: string,
        session: ClientSession,
    ): Promise<void> {
        await agreementService.accept(userId, projectId, ip, session);
    }

    public async lockAgreement(
        userId: string,
        projectId: string,
        session: ClientSession,
    ): Promise<void> {
        await agreementService.lock(userId, projectId, session);
    }

    /** The project's history, newest first, for either side (R4-09). */
    public async activity(userId: string, projectId: string) {
        const project = await ProjectModel.findById(oid(projectId)).lean().exec();
        if (
            !project ||
            (project.clientId.toString() !== userId && project.agencyId?.toString() !== userId)
        ) {
            throw new NotFoundError("That project does not exist.");
        }
        const rows = await ProjectActivityModel.find({ projectId: project._id })
            .sort({ at: -1, _id: -1 })
            .limit(100)
            .lean()
            .exec();
        return {
            activity: rows.map((r) => ({
                id: r._id.toString(),
                at: r.at.toISOString(),
                actor: r.actor,
                kind: r.kind,
                text: r.text,
                refId: r.refId,
            })),
        };
    }

    /** The project's change requests, newest first, for either side. `mine` says you raised it. */
    public async changes(userId: string, projectId: string) {
        const project = await ProjectModel.findById(oid(projectId)).lean().exec();
        if (
            !project ||
            (project.clientId.toString() !== userId && project.agencyId?.toString() !== userId)
        ) {
            throw new NotFoundError("That project does not exist.");
        }
        const rows = await ChangeRequestModel.find({ projectId: project._id })
            .sort({ createdAt: -1 })
            .limit(50)
            .lean()
            .exec();
        return {
            changes: rows.map((r) => ({
                id: r._id.toString(),
                request: r.request,
                costMinor: r.costMinor,
                weeks: r.weeks,
                status: r.status,
                mine: r.raisedById.toString() === userId,
                createdAt: r.createdAt.toISOString(),
            })),
        };
    }

    /** The project's disputes for either side, with the staff question that is waiting for this caller, if any. */
    public async disputes(userId: string, projectId: string) {
        const project = await ProjectModel.findById(oid(projectId)).lean().exec();
        const clientSide = project?.clientId.toString() === userId;
        if (!project || (!clientSide && project.agencyId?.toString() !== userId)) {
            throw new NotFoundError("That project does not exist.");
        }
        const party: Party = clientSide ? "client" : "agency";
        const rows = await DisputeModel.find({ projectId: project._id })
            .sort({ openedAt: -1 })
            .limit(50)
            .lean()
            .exec();
        return {
            disputes: rows.map((d) => ({
                id: d._id.toString(),
                milestoneId: d.milestoneId.toString(),
                title: d.title,
                status: d.status,
                openedByMe: d.openedBy === party,
                // Both sides see what the other put in, by name; the storage id stays internal (R5-04).
                evidence: d.evidence.map((e) => ({ party: e.party, file: e.name })),
                question: d.ask?.who === party && d.status === "info" ? d.ask.text : null,
                outcome: d.outcome
                    ? {
                          kind: d.outcome.kind,
                          agencyPercent: d.outcome.agencyPercent,
                          reason: d.outcome.reason,
                      }
                    : null,
                openedAt: d.openedAt.toISOString(),
            })),
        };
    }

    public async openDispute(
        userId: string,
        milestoneId: string,
        input: { title: string; statement: string },
        session: ClientSession,
    ): Promise<string> {
        const milestone = await MilestoneModel.findById(oid(milestoneId)).session(session).exec();
        if (!milestone) throw new NotFoundError("That milestone does not exist.");
        const by = await this.partyOf(userId, milestone.projectId.toString(), session);
        const id = await disputeService.open({ milestoneId, by, byId: userId, ...input }, session);
        await recordActivity(session, {
            projectId: milestone.projectId,
            actor: by,
            kind: "dispute_opened",
            text: `A dispute was opened on milestone ${milestone.number}.`,
            refId: id,
        });
        return id;
    }

    /** A file already uploaded against the project becomes evidence on a dispute (R5-04). */
    public async addDisputeEvidence(
        userId: string,
        id: string,
        fileId: string,
        session: ClientSession,
    ): Promise<void> {
        await this.hideForeign(() => disputeService.addEvidence(userId, id, fileId, session));
    }

    public async answerDispute(
        userId: string,
        id: string,
        text: string,
        session: ClientSession,
    ): Promise<void> {
        // A stranger learns nothing about the dispute's state: check membership before the state is looked at.
        const dispute = await DisputeModel.findById(oid(id, "That dispute"))
            .session(session)
            .lean()
            .exec();
        if (!dispute) throw new NotFoundError("That dispute does not exist.");
        await this.partyOf(userId, dispute.projectId.toString(), session);
        await this.hideForeign(() => disputeService.answer(userId, id, text, session));
    }

    public async review(
        clientId: string,
        projectId: string,
        input: { stars: number; text: string },
        session: ClientSession,
    ): Promise<string> {
        assertNoContact({ text: input.text });
        return this.hideForeign(() =>
            reviewModerationService.submit({ projectId, clientId, ...input }, session),
        );
    }

    // ---- helpers -----------------------------------------------------------------------------------------

    private async partyOf(
        userId: string,
        projectId: string,
        session: ClientSession,
    ): Promise<Party> {
        const project = await ProjectModel.findById(oid(projectId)).session(session).lean().exec();
        if (project?.clientId.toString() === userId) return "client";
        if (project?.agencyId?.toString() === userId) return "agency";
        throw new NotFoundError("That project does not exist.");
    }

    /** A Forbidden from a lower service means "not your record": answer 404 so nothing is confirmed (J-12). */
    private async hideForeign<T>(work: () => Promise<T>): Promise<T> {
        try {
            return await work();
        } catch (error) {
            if (error instanceof ForbiddenError) {
                throw new NotFoundError("That record does not exist.");
            }
            throw error;
        }
    }

    private async milestoneOf(
        milestoneId: string,
        side: "client" | "agency",
        userId: string,
        session: ClientSession,
    ) {
        const milestone = await MilestoneModel.findById(oid(milestoneId, "That milestone"))
            .session(session)
            .exec();
        const project = milestone
            ? await ProjectModel.findById(milestone.projectId).session(session).exec()
            : null;
        const owner = side === "client" ? project?.clientId : project?.agencyId;
        if (!milestone || !project || owner?.toString() !== userId) {
            throw new NotFoundError("That milestone does not exist.");
        }
        return { milestone, project };
    }
}

export const deliveryFlowService = new DeliveryFlowService();
