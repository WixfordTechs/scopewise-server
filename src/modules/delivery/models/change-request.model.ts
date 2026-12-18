import { Schema, model, type Types } from "mongoose";
import {
    change_statuses,
    parties,
    type ChangeStatus,
    type Party,
} from "@modules/delivery/delivery.constants.js";

export interface ChangeNote {
    text: string;
    byId: Types.ObjectId;
    at: Date;
}

/** D-01: a change to an active project's scope, decided by the other party, never by staff. */
export interface ChangeRequestDoc {
    readonly _id: Types.ObjectId;
    projectId: Types.ObjectId;
    raisedBy: Party;
    raisedById: Types.ObjectId;
    scopeVersion: number;
    request: string;
    costMinor: number;
    weeks: number;
    mvp: string;
    status: ChangeStatus;
    decidedAt: Date | null;
    decidedById: Types.ObjectId | null;
    nudgedAt: Date | null;
    notes: ChangeNote[];
    createdAt: Date;
}

const schema = new Schema<ChangeRequestDoc>(
    {
        projectId: { type: Schema.Types.ObjectId, required: true, index: true },
        raisedBy: { type: String, enum: parties, required: true },
        raisedById: { type: Schema.Types.ObjectId, required: true },
        scopeVersion: { type: Number, required: true, min: 1 },
        request: { type: String, required: true, trim: true, maxlength: 1000 },
        costMinor: { type: Number, required: true, validate: Number.isInteger },
        weeks: { type: Number, required: true, min: 0 },
        mvp: { type: String, default: "", maxlength: 80 },
        status: { type: String, enum: change_statuses, default: "awaiting" },
        decidedAt: { type: Date, default: null },
        decidedById: { type: Schema.Types.ObjectId, default: null },
        nudgedAt: { type: Date, default: null },
        notes: {
            type: [
                new Schema<ChangeNote>(
                    {
                        text: { type: String, required: true, maxlength: 1000 },
                        byId: { type: Schema.Types.ObjectId, required: true },
                        at: { type: Date, default: () => new Date() },
                    },
                    { _id: false },
                ),
            ],
            default: [],
        },
    },
    {
        collection: "delivery_change_requests",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
schema.index({ status: 1, createdAt: -1 });

export const ChangeRequestModel = model<ChangeRequestDoc>("DeliveryChangeRequest", schema);
