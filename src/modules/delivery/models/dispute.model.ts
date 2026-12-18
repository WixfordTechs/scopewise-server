import { Schema, model, type Types } from "mongoose";
import {
    decision_kinds,
    dispute_statuses,
    parties,
    type DecisionKind,
    type DisputeStatus,
    type Party,
} from "@modules/delivery/delivery.constants.js";

export interface DisputeDoc {
    readonly _id: Types.ObjectId;
    milestoneId: Types.ObjectId;
    projectId: Types.ObjectId;
    openedBy: Party;
    openedById: Types.ObjectId;
    status: DisputeStatus;
    title: string;
    clientStatement: string;
    agencyStatement: string;
    /** The milestone scope as it was when the dispute opened. */
    lockedScope: string;
    evidence: { party: Party; name: string; mediaId: Types.ObjectId | null }[];
    ask: { who: Party; text: string; at: Date; byId: Types.ObjectId } | null;
    outcome: {
        kind: DecisionKind;
        agencyPercent: number;
        byId: Types.ObjectId;
        at: Date;
        reason: string;
    } | null;
    openedAt: Date;
}

const schema = new Schema<DisputeDoc>(
    {
        milestoneId: { type: Schema.Types.ObjectId, required: true },
        projectId: { type: Schema.Types.ObjectId, required: true },
        openedBy: { type: String, enum: parties, required: true },
        openedById: { type: Schema.Types.ObjectId, required: true },
        status: { type: String, enum: dispute_statuses, default: "open" },
        title: { type: String, required: true, trim: true, maxlength: 200 },
        clientStatement: { type: String, default: "", maxlength: 2000 },
        agencyStatement: { type: String, default: "", maxlength: 2000 },
        lockedScope: { type: String, default: "", maxlength: 500 },
        evidence: {
            type: [
                new Schema(
                    {
                        party: { type: String, enum: parties, required: true },
                        name: { type: String, required: true, maxlength: 200 },
                        mediaId: { type: Schema.Types.ObjectId, default: null },
                    },
                    { _id: false },
                ),
            ],
            default: [],
        },
        ask: {
            type: new Schema(
                {
                    who: { type: String, enum: parties, required: true },
                    text: { type: String, required: true, maxlength: 500 },
                    at: { type: Date, default: () => new Date() },
                    byId: { type: Schema.Types.ObjectId, required: true },
                },
                { _id: false },
            ),
            default: null,
        },
        outcome: {
            type: new Schema(
                {
                    kind: { type: String, enum: decision_kinds, required: true },
                    agencyPercent: { type: Number, required: true },
                    byId: { type: Schema.Types.ObjectId, required: true },
                    at: { type: Date, required: true },
                    reason: { type: String, required: true, maxlength: 2000 },
                },
                { _id: false },
            ),
            default: null,
        },
        openedAt: { type: Date, default: () => new Date() },
    },
    { collection: "delivery_disputes", versionKey: false },
);
// D-04: one unresolved dispute per milestone.
schema.index(
    { milestoneId: 1 },
    { unique: true, partialFilterExpression: { status: { $in: ["open", "info"] } } },
);
schema.index({ status: 1, openedAt: -1 });

export const DisputeModel = model<DisputeDoc>("DeliveryDispute", schema);
