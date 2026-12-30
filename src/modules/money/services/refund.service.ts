import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    ConflictError,
    InvalidIdError,
    NotFoundError,
    PreconditionFailedError,
} from "@shared/errors/app.error.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";
import { staffNotificationProducer } from "@modules/notifications/staff-notification.producer.js";
import {
    demo_simulated_label,
    refund_state_machine,
    type RefundStatus,
} from "@modules/money/money.constants.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { RefundModel, type RefundDoc } from "@modules/money/models/refund.model.js";
import { moneyService, type MoneyService } from "@modules/money/services/money.service.js";
import { ledgerService, type LedgerService } from "@modules/money/services/ledger.service.js";

const oid = (value: string, what: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError(`${what} is not a valid id.`);
    return new Types.ObjectId(value);
};

/** The single read model for a refund, whether a client, the agency or staff is looking at it. */
export interface RefundView {
    readonly id: string;
    readonly fundId: string;
    readonly projectId: string | null;
    readonly agencyId: string | null;
    readonly milestoneId: string | null;
    readonly kind: "dispute" | "customer_request";
    readonly amountMinor: number;
    readonly currency: "BDT";
    readonly reason: string;
    readonly status: RefundStatus;
    /** True when the refund was executed by the deterministic simulated operation. */
    readonly simulated: boolean;
    /** Always the shared label when `simulated` is true: never an actual transfer. */
    readonly simulation: string | null;
    readonly providerRef: string | null;
    readonly requestedAt: string | null;
    readonly approvedAt: string | null;
    readonly rejectedAt: string | null;
    readonly rejectionReason: string | null;
    readonly confirmedAt: string | null;
    readonly failureReason: string | null;
    readonly createdAt: string;
}

export const refundView = (
    row: RefundDoc,
    milestoneId: Types.ObjectId | string | null = null,
): RefundView => ({
    id: row._id.toString(),
    fundId: row.fundId.toString(),
    projectId: row.projectId?.toString() ?? null,
    agencyId: row.agencyId?.toString() ?? null,
    milestoneId: milestoneId ? String(milestoneId) : null,
    kind: row.kind,
    amountMinor: row.amountMinor,
    currency: "BDT",
    reason: row.why,
    status: row.status,
    simulated: row.simulation !== null,
    simulation: row.simulation,
    providerRef: row.providerRef,
    requestedAt: row.requestedAt?.toISOString() ?? null,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    rejectedAt: row.rejectedAt?.toISOString() ?? null,
    rejectionReason: row.rejectionReason,
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    failureReason: row.failureReason,
    createdAt: row.createdAt.toISOString(),
});

const assertTransition = (from: RefundStatus, to: RefundStatus): void => {
    if (!refund_state_machine[from].includes(to)) {
        throw new ConflictError(`A refund that is ${from} cannot become ${to}.`);
    }
};

/**
 * Refunds (F-06). One refund per fund may be open at a time; a client request must be approved by staff before
 * any money leaves, and the approval is what settles the held fund into `refund_in_transit`.
 *
 * The ShurjoPay public Sandbox exposes no refund operation — the official SDK has no call for it — so the last
 * step ("the partner paid the refund") is a deterministic **simulated** operation, always labelled
 * `DEMO_SIMULATED`. It posts the same ledger entries a real partner refund would, so the books stay honest,
 * and it never claims that money was actually returned.
 */
export class RefundService {
    constructor(
        private readonly ledger: LedgerService = ledgerService,
        private readonly audit: AuditService = auditService,
        private readonly money: MoneyService = moneyService,
    ) {}

    // ---- client: ask ---------------------------------------------------------------------------------------

    /**
     * A client asks for a full or partial refund of a milestone that is still funded and unsettled. The fund is
     * not touched here: only an approved request may move money.
     */
    public async requestForClient(
        clientId: string,
        milestoneId: string,
        input: { amountMinor: number; reason: string },
        session: ClientSession,
    ): Promise<RefundView> {
        const milestone = await MilestoneModel.findById(oid(milestoneId, "Milestone"))
            .session(session)
            .exec();
        if (!milestone) throw new NotFoundError("That milestone does not exist.");
        const project = await ProjectModel.findById(milestone.projectId).session(session).exec();
        if (project?.clientId.toString() !== clientId) {
            throw new NotFoundError("That milestone does not exist.");
        }
        if (!project.agencyId) {
            throw new PreconditionFailedError(
                "There is no agency on this project to refund against.",
            );
        }
        if (milestone.disputed) {
            throw new ConflictError("This milestone is disputed. Open an agency decision instead.");
        }
        if (milestone.state === "approved") {
            throw new ConflictError("An approved milestone cannot be refunded.");
        }
        const fund = await FundModel.findOne({ milestoneId: milestone._id })
            .session(session)
            .exec();
        if (!fund) throw new PreconditionFailedError("This milestone has not been funded yet.");
        if (fund.clientId.toString() !== clientId) {
            throw new NotFoundError("That milestone does not exist.");
        }
        if (fund.status !== "held") {
            throw new ConflictError(
                "This milestone payment is already settled. Use the dispute process instead.",
            );
        }
        if (input.amountMinor < 1 || input.amountMinor > fund.amountMinor) {
            throw new ConflictError(
                "A refund must be at least 1 minor unit and no more than the amount held.",
            );
        }
        const open = await RefundModel.findOne({
            fundId: fund._id,
            status: { $in: ["requested", "approved", "processing"] },
        })
            .session(session)
            .exec();
        if (open) throw new ConflictError("A refund for this milestone is already open.");

        let doc;
        try {
            [doc] = await RefundModel.create(
                [
                    {
                        fundId: fund._id,
                        clientId: fund.clientId,
                        agencyId: fund.agencyId,
                        projectId: fund.projectId,
                        kind: "customer_request",
                        amountMinor: input.amountMinor,
                        why: input.reason,
                        status: "requested",
                        requestedBy: fund.clientId,
                        requestedAt: new Date(),
                    },
                ],
                { session },
            );
        } catch (error) {
            if ((error as { code?: number }).code === 11000) {
                throw new ConflictError("A refund for this milestone is already open.");
            }
            throw error;
        }
        if (!doc) throw new ConflictError("The refund request could not be created.");
        await this.audit.record(
            {
                event: "money.refund_requested",
                actorId: clientId,
                targetType: "refund",
                targetId: doc._id,
                metadata: { amountMinor: input.amountMinor, fundId: fund._id.toString() },
            },
            { session },
        );
        await staffNotificationProducer.refundRequested({ refundId: doc._id.toString() }, session);
        return refundView(doc.toObject(), milestone._id);
    }

    // ---- staff: decide -------------------------------------------------------------------------------------

    /** Approving settles the held fund: the refunded part goes to `refund_in_transit`, the rest to the agency. */
    public async approve(
        staff: AuthenticatedStaff,
        id: string,
        session: ClientSession,
    ): Promise<RefundView> {
        const refund = await this.load(id, session);
        if (refund.kind === "dispute") {
            throw new ConflictError("A dispute refund is already in progress.");
        }
        assertTransition(refund.status, "approved");
        const fund = await FundModel.findById(refund.fundId).session(session).exec();
        if (!fund) throw new NotFoundError("That fund does not exist.");
        if (fund.status !== "held") {
            throw new ConflictError("That milestone payment is already settled.");
        }
        if (refund.amountMinor > fund.amountMinor) {
            throw new ConflictError("That refund is more than the amount held for this milestone.");
        }
        const approved = await RefundModel.findOneAndUpdate(
            { _id: refund._id, status: "requested" },
            {
                $set: {
                    status: "approved",
                    approvedBy: new Types.ObjectId(staff.id),
                    approvedAt: new Date(),
                },
            },
            { session, returnDocument: "after" },
        ).exec();
        if (!approved)
            throw new ConflictError("That refund request changed. Reload and try again.");
        await this.money.settleForRefundRequest(
            fund._id.toString(),
            { refundRequestId: refund._id, refundMinor: refund.amountMinor },
            session,
        );
        await this.audit.record(
            {
                event: "money.refund_approved",
                actorId: staff.id,
                targetType: "refund",
                targetId: refund._id,
                metadata: { amountMinor: refund.amountMinor },
            },
            { session },
        );
        await queueNotice(
            {
                userId: refund.clientId.toString(),
                kind: "money.refund_approved",
                title: "Your refund request was approved",
                subtitle: "The refund is being processed.",
                key: `refund:${refund._id.toString()}:approved`,
            },
            session,
        );
        return refundView(await this.reload(refund._id, session));
    }

    public async reject(
        staff: AuthenticatedStaff,
        id: string,
        note: string,
        session: ClientSession,
    ): Promise<RefundView> {
        const refund = await this.load(id, session);
        assertTransition(refund.status, "rejected");
        const updated = await RefundModel.findOneAndUpdate(
            { _id: refund._id, status: "requested" },
            {
                $set: {
                    status: "rejected",
                    rejectedBy: new Types.ObjectId(staff.id),
                    rejectedAt: new Date(),
                    rejectionReason: note,
                },
            },
            { session, returnDocument: "after" },
        ).exec();
        if (!updated) throw new ConflictError("Only a requested refund can be rejected.");
        await this.audit.record(
            {
                event: "money.refund_rejected",
                actorId: staff.id,
                targetType: "refund",
                targetId: refund._id,
                metadata: { reason: note.slice(0, 80) },
            },
            { session },
        );
        await queueNotice(
            {
                userId: refund.clientId.toString(),
                kind: "money.refund_rejected",
                title: "Your refund request was not approved",
                subtitle: "Your milestone payment is still held.",
                key: `refund:${refund._id.toString()}:rejected`,
            },
            session,
        );
        return refundView(await this.reload(refund._id, session));
    }

    // ---- staff: execute ------------------------------------------------------------------------------------

    /**
     * Executes a processing refund. No provider in this system can refund, so the operation is simulated:
     * the ledger is written exactly as a partner refund would write it and the record is labelled
     * `DEMO_SIMULATED` with a deterministic reference. Nothing here says real money moved.
     */
    public async executeSimulated(
        staff: AuthenticatedStaff,
        id: string,
        session: ClientSession,
    ): Promise<RefundView> {
        const refund = await this.load(id, session);
        assertTransition(refund.status, "done");
        const updated = await RefundModel.findOneAndUpdate(
            { _id: refund._id, status: "processing" },
            {
                $set: {
                    status: "done",
                    confirmedBy: new Types.ObjectId(staff.id),
                    confirmedAt: new Date(),
                    simulation: demo_simulated_label,
                    providerRef: `${demo_simulated_label}-REFUND-${refund._id.toString()}`,
                },
            },
            { session, returnDocument: "after" },
        ).exec();
        if (!updated) throw new ConflictError("That refund is not waiting to be paid.");
        await this.ledger.post(
            {
                txKey: `refund:${refund._id.toString()}:paid`,
                refType: "refund",
                refId: refund._id,
                memo: "Refund settled to the client (DEMO_SIMULATED)",
                lines: [
                    {
                        account: "refund_in_transit",
                        direction: "debit",
                        amountMinor: refund.amountMinor,
                        partyId: refund.clientId,
                    },
                    {
                        account: "partner_cash",
                        direction: "credit",
                        amountMinor: refund.amountMinor,
                    },
                ],
            },
            session,
        );
        await this.audit.record(
            {
                event: "money.refund_simulated",
                actorId: staff.id,
                targetType: "refund",
                targetId: refund._id,
                metadata: {
                    amountMinor: refund.amountMinor,
                    simulation: demo_simulated_label,
                },
            },
            { session },
        );
        await queueNotice(
            {
                userId: refund.clientId.toString(),
                kind: "money.refund_done",
                title: "Your refund was processed",
                subtitle: "This is a DEMO simulation. No real money was returned.",
                key: `refund:${refund._id.toString()}:done`,
            },
            session,
        );
        return refundView(await this.reload(refund._id, session));
    }

    /**
     * A refund the partner could not pay: the money returns to the client's held balance with a reversing
     * posting, so the ledger stays balanced and the client can ask again.
     */
    public async fail(
        staff: AuthenticatedStaff,
        id: string,
        reason: string,
        session: ClientSession,
    ): Promise<RefundView> {
        const refund = await this.load(id, session);
        assertTransition(refund.status, "failed");
        const updated = await RefundModel.findOneAndUpdate(
            { _id: refund._id, status: "processing" },
            { $set: { status: "failed", failureReason: reason.slice(0, 200) } },
            { session, returnDocument: "after" },
        ).exec();
        if (!updated) throw new ConflictError("Only a refund in progress can fail.");
        await this.ledger.post(
            {
                txKey: `refund:${refund._id.toString()}:failed`,
                refType: "refund",
                refId: refund._id,
                memo: "Refund failed, the money is held for the client again",
                reversal: true,
                lines: [
                    {
                        account: "refund_in_transit",
                        direction: "debit",
                        amountMinor: refund.amountMinor,
                        partyId: refund.clientId,
                    },
                    {
                        account: "client_held",
                        direction: "credit",
                        amountMinor: refund.amountMinor,
                        partyId: refund.clientId,
                    },
                ],
            },
            session,
        );
        await this.audit.record(
            {
                event: "money.refund_failed",
                actorId: staff.id,
                targetType: "refund",
                targetId: refund._id,
                metadata: { reason: reason.slice(0, 80) },
            },
            { session },
        );
        return refundView(await this.reload(refund._id, session));
    }

    // ---- read ----------------------------------------------------------------------------------------------

    /** A client's own refunds, newest first. */
    public async forClient(clientId: string, limit = 50): Promise<RefundView[]> {
        const rows = await RefundModel.find({ clientId: oid(clientId, "Client") })
            .sort({ createdAt: -1, _id: -1 })
            .limit(limit)
            .lean()
            .exec();
        return rows.map((row) => refundView(row as unknown as RefundDoc));
    }

    /** The refunds attached to one project. Only the client and the hired agency may read them. */
    public async forProject(viewerId: string, projectId: string): Promise<RefundView[]> {
        const project = await ProjectModel.findById(oid(projectId, "Project")).lean().exec();
        if (
            !project ||
            (project.clientId.toString() !== viewerId && project.agencyId?.toString() !== viewerId)
        ) {
            throw new NotFoundError("That project does not exist.");
        }
        const rows = await RefundModel.find({ projectId: project._id })
            .sort({ createdAt: -1, _id: -1 })
            .limit(100)
            .lean()
            .exec();
        const funds = await FundModel.find({ projectId: project._id })
            .select({ milestoneId: 1, _id: 1 })
            .lean()
            .exec();
        const byFund = new Map(funds.map((f) => [f._id.toString(), f.milestoneId.toString()]));
        return rows.map((row) =>
            refundView(row as unknown as RefundDoc, byFund.get(row.fundId.toString()) ?? null),
        );
    }

    /** Staff list for the funds screen: every refund, newest first, optionally filtered by status. */
    public async staffList(session?: ClientSession, status?: RefundStatus) {
        const rows = await RefundModel.find(status ? { status } : {})
            .sort({ createdAt: -1, _id: -1 })
            .limit(200)
            .session(session ?? null)
            .lean()
            .exec();
        const funds = await FundModel.find({ _id: { $in: rows.map((r) => r.fundId) } })
            .select({ milestoneId: 1, _id: 1 })
            .session(session ?? null)
            .lean()
            .exec();
        const byFund = new Map(funds.map((f) => [f._id.toString(), f.milestoneId.toString()]));
        return rows.map((row) =>
            refundView(row as unknown as RefundDoc, byFund.get(row.fundId.toString()) ?? null),
        );
    }

    private async load(id: string, session: ClientSession) {
        const doc = await RefundModel.findById(oid(id, "Refund")).session(session).exec();
        if (!doc) throw new NotFoundError("That refund does not exist.");
        return doc;
    }

    private async reload(id: Types.ObjectId, session: ClientSession): Promise<RefundDoc> {
        const doc = await RefundModel.findById(id).session(session).exec();
        if (!doc) throw new NotFoundError("That refund does not exist.");
        return doc.toObject();
    }
}

export const refundService = new RefundService();
