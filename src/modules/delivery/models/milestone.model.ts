import { Schema, model, type Types } from "mongoose";
import {
    milestone_results,
    milestone_states,
    type MilestoneState,
} from "@modules/delivery/delivery.constants.js";

/**
 * A project milestone, non-monetary state only (N-DEL-01). `amountMinor` is the agreed share for display; the fund
 * that holds the money is P8's, referenced by `fundId` and `via`. `disputed` freezes the milestone (D-04).
 */
export interface MilestoneDoc {
    readonly _id: Types.ObjectId;
    projectId: Types.ObjectId;
    number: number;
    scope: string;
    amountMinor: number;
    state: MilestoneState;
    disputed: boolean;
    result: (typeof milestone_results)[number] | null;
    submittedAt: Date | null;
    deliveryNote: string | null;
    changesNote: string | null;
    fundId: string | null;
    via: string | null;
    fundedAt: Date | null;
    createdAt: Date;
}

const schema = new Schema<MilestoneDoc>(
    {
        projectId: { type: Schema.Types.ObjectId, required: true },
        number: { type: Number, required: true, min: 1 },
        scope: { type: String, required: true, trim: true, maxlength: 500 },
        amountMinor: { type: Number, required: true, min: 0, validate: Number.isInteger },
        state: { type: String, enum: milestone_states, default: "in_progress" },
        disputed: { type: Boolean, default: false },
        result: { type: String, enum: [...milestone_results, null], default: null },
        submittedAt: { type: Date, default: null },
        deliveryNote: { type: String, default: null, maxlength: 500 },
        changesNote: { type: String, default: null, maxlength: 500 },
        fundId: { type: String, default: null },
        via: { type: String, default: null },
        fundedAt: { type: Date, default: null },
    },
    {
        collection: "delivery_milestones",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
schema.index({ projectId: 1, number: 1 }, { unique: true });
// The daily auto-release run looks for submitted milestones by age (P9 H-05).
schema.index({ state: 1, submittedAt: 1 });

export const MilestoneModel = model<MilestoneDoc>("DeliveryMilestone", schema);
