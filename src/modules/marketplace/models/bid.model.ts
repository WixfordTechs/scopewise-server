import { Schema, model, type Types } from "mongoose";
import {
    bid_statuses,
    hide_reasons,
    type BidStatus,
} from "@modules/marketplace/marketplace.constants.js";

export interface BidDoc {
    readonly _id: Types.ObjectId;
    projectId: Types.ObjectId;
    agencyId: Types.ObjectId;
    amountMinor: number;
    weeks: number;
    /** Fit score 0–100 from the ranking service (M10-T05); null until that exists. Never affected by sponsorship. */
    fit: number | null;
    status: BidStatus;
    /** Where a hidden bid goes back to on restore. */
    previousStatus: BidStatus | null;
    hideReason: string | null;
    note: string | null;
    leftOut: string[];
    /** The milestone outline: shares add up to 100 (D3). The real plan is proposed after hiring. */
    milestones: BidMilestone[];
    /** Signed distance from the client's budget in basis points, kept so the comparison never recomputes it. */
    deviationBps: number | null;
    deviationReason: string | null;
    /** The bid stops being live after this moment; null on bids placed before validity existed (D2). */
    validUntil: Date | null;
    /** 1 for the first offer; each revision bumps it and keeps the previous offer in `revisions`. */
    version: number;
    revisions: BidRevision[];
    createdAt: Date;
}

export interface BidMilestone {
    scope: string;
    sharePercent: number;
}

/** What a bid said before a revision replaced it (M11-T08 bid history). */
export interface BidRevision {
    version: number;
    amountMinor: number;
    weeks: number;
    note: string | null;
    leftOut: string[];
    milestones: BidMilestone[];
    deviationBps: number | null;
    deviationReason: string | null;
    validUntil: Date | null;
    replacedAt: Date;
}

const milestoneSchema = new Schema<BidMilestone>(
    {
        scope: { type: String, required: true, maxlength: 200 },
        sharePercent: {
            type: Number,
            required: true,
            min: 1,
            max: 100,
            validate: Number.isInteger,
        },
    },
    { _id: false },
);

const schema = new Schema<BidDoc>(
    {
        projectId: { type: Schema.Types.ObjectId, required: true, index: true },
        agencyId: { type: Schema.Types.ObjectId, required: true, index: true },
        amountMinor: { type: Number, required: true, min: 0, validate: Number.isInteger },
        weeks: { type: Number, required: true, min: 1 },
        fit: { type: Number, min: 0, max: 100, default: null },
        status: { type: String, enum: bid_statuses, default: "submitted" },
        previousStatus: { type: String, enum: [...bid_statuses, null], default: null },
        hideReason: { type: String, enum: [...hide_reasons, null], default: null },
        note: { type: String, default: null, maxlength: 500 },
        leftOut: { type: [String], default: [] },
        milestones: { type: [milestoneSchema], default: [] },
        deviationBps: { type: Number, default: null },
        deviationReason: { type: String, default: null, maxlength: 500 },
        validUntil: { type: Date, default: null },
        version: { type: Number, default: 1, min: 1 },
        revisions: {
            type: [
                new Schema<BidRevision>(
                    {
                        version: { type: Number, required: true },
                        amountMinor: { type: Number, required: true },
                        weeks: { type: Number, required: true },
                        note: { type: String, default: null },
                        leftOut: { type: [String], default: [] },
                        milestones: { type: [milestoneSchema], default: [] },
                        deviationBps: { type: Number, default: null },
                        deviationReason: { type: String, default: null },
                        validUntil: { type: Date, default: null },
                        replacedAt: { type: Date, required: true },
                    },
                    { _id: false },
                ),
            ],
            default: [],
        },
    },
    {
        collection: "marketplace_bids",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
// One live bid per agency and project (M11-T03 duplicate-bid rule); a withdrawn or removed bid frees the slot.
schema.index(
    { projectId: 1, agencyId: 1 },
    {
        unique: true,
        partialFilterExpression: { status: { $in: ["submitted", "shortlisted", "won", "hidden"] } },
    },
);

export const BidModel = model<BidDoc>("MarketplaceBid", schema);
