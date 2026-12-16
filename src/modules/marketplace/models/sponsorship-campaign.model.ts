import { Schema, model, type Types } from "mongoose";
import {
    campaign_statuses,
    type CampaignStatus,
} from "@modules/marketplace/marketplace.constants.js";

/**
 * A sponsorship campaign (M-04). It is a label and a placement request: nothing here feeds the fit score and no
 * charge exists (billing is P8). Impressions and clicks stay 0 until the marketplace counts them.
 */
export interface CampaignDoc {
    readonly _id: Types.ObjectId;
    agencyId: Types.ObjectId;
    categories: string[];
    status: CampaignStatus;
    affiliated: boolean;
    affiliationDisclosed: boolean;
    decisionReason: string | null;
    decidedBy: Types.ObjectId | null;
    startedAt: Date | null;
    impressions: number;
    clicks: number;
    createdAt: Date;
}

const schema = new Schema<CampaignDoc>(
    {
        agencyId: { type: Schema.Types.ObjectId, required: true },
        categories: { type: [String], default: [] },
        status: { type: String, enum: campaign_statuses, default: "pending" },
        affiliated: { type: Boolean, default: false },
        affiliationDisclosed: { type: Boolean, default: false },
        decisionReason: { type: String, default: null, maxlength: 500 },
        decidedBy: { type: Schema.Types.ObjectId, default: null },
        startedAt: { type: Date, default: null },
        impressions: { type: Number, default: 0, min: 0 },
        clicks: { type: Number, default: 0, min: 0 },
    },
    {
        collection: "sponsorship_campaigns",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
// A rejected or stopped campaign is final; the agency applies again as a new one. Only one may be open at a time.
schema.index(
    { agencyId: 1 },
    { unique: true, partialFilterExpression: { status: { $in: ["pending", "active"] } } },
);

export const CampaignModel = model<CampaignDoc>("SponsorshipCampaign", schema);
