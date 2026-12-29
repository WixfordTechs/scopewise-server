import { Schema, model, type Types } from "mongoose";
import {
    refund_kinds,
    refund_statuses,
    type RefundKind,
    type RefundStatus,
} from "@modules/money/money.constants.js";

/**
 * A refund against one funded milestone.
 *
 * Two ways a refund appears: staff settling a dispute/split (`dispute`, created straight into `processing`
 * because the money is already in `refund_in_transit`), or the client asking for one (`customer_request`,
 * created `requested` and needing staff approval before any money moves).
 *
 * `requestKey` is the idempotency key for a client request, so a repeated submit cannot create a second
 * refund. At most one refund per fund may be open (requested/approved/processing) at a time.
 */
export interface RefundDoc {
    readonly _id: Types.ObjectId;
    fundId: Types.ObjectId;
    clientId: Types.ObjectId;
    agencyId: Types.ObjectId | null;
    projectId: Types.ObjectId | null;
    kind: RefundKind;
    amountMinor: number;
    /** The client's or staff's reason. Bounded and never a free-text field for ledger data. */
    why: string;
    status: RefundStatus;
    requestedBy: Types.ObjectId | null;
    requestedAt: Date | null;
    approvedBy: Types.ObjectId | null;
    approvedAt: Date | null;
    rejectedBy: Types.ObjectId | null;
    rejectedAt: Date | null;
    rejectionReason: string | null;
    confirmedBy: Types.ObjectId | null;
    confirmedAt: Date | null;
    failureReason: string | null;
    /** `DEMO_SIMULATED` when the refund was executed by the deterministic simulated operation. */
    simulation: string | null;
    /** The partner reference for a real refund, or the deterministic simulated reference. */
    providerRef: string | null;
    requestKey: string | null;
    createdAt: Date;
    updatedAt: Date;
}

const schema = new Schema<RefundDoc>(
    {
        fundId: { type: Schema.Types.ObjectId, required: true, index: true },
        clientId: { type: Schema.Types.ObjectId, required: true, index: true },
        agencyId: { type: Schema.Types.ObjectId, default: null },
        projectId: { type: Schema.Types.ObjectId, default: null, index: true },
        kind: { type: String, enum: refund_kinds, default: "dispute" },
        amountMinor: { type: Number, required: true, min: 1, validate: Number.isInteger },
        why: { type: String, required: true, maxlength: 200 },
        status: { type: String, enum: refund_statuses, default: "processing" },
        requestedBy: { type: Schema.Types.ObjectId, default: null },
        requestedAt: { type: Date, default: null },
        approvedBy: { type: Schema.Types.ObjectId, default: null },
        approvedAt: { type: Date, default: null },
        rejectedBy: { type: Schema.Types.ObjectId, default: null },
        rejectedAt: { type: Date, default: null },
        rejectionReason: { type: String, default: null, maxlength: 500 },
        confirmedBy: { type: Schema.Types.ObjectId, default: null },
        confirmedAt: { type: Date, default: null },
        failureReason: { type: String, default: null, maxlength: 200 },
        simulation: { type: String, default: null, maxlength: 40 },
        providerRef: { type: String, default: null, maxlength: 160 },
        requestKey: { type: String, default: null, maxlength: 120 },
    },
    {
        collection: "money_refunds",
        timestamps: { createdAt: true, updatedAt: true },
        versionKey: false,
    },
);

schema.index({ createdAt: -1 });
schema.index({ status: 1, createdAt: -1 });
/** Duplicate-request protection: one open refund per fund. */
schema.index(
    { fundId: 1 },
    {
        unique: true,
        partialFilterExpression: { status: { $in: ["requested", "approved", "processing"] } },
        name: "one_open_refund_per_fund",
    },
);
schema.index(
    { requestKey: 1 },
    {
        unique: true,
        partialFilterExpression: { requestKey: { $type: "string" } },
        name: "refund_request_key",
    },
);

export const RefundModel = model<RefundDoc>("MoneyRefund", schema);
