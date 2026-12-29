import { Schema, model, type Types } from "mongoose";
import {
    campaign_statuses,
    type CampaignStatus,
} from "@modules/marketplace/marketplace.constants.js";
import {
    sponsorship_payment_statuses,
    type SponsorshipPaymentStatus,
} from "@modules/money/money.constants.js";

/**
 * A sponsorship campaign (M-04). It is a label and a placement request: nothing here feeds the fit score. The
 * placement fee is collected through the provider-neutral payment flow; while the Sandbox is the only provider
 * the collection is a sandbox checkout and `paymentSandbox` stays true, so the screen never implies real money.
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
    /** Placement fee in BDT minor units, snapshotted when the campaign is created. */
    amountMinor: number;
    paymentStatus: SponsorshipPaymentStatus;
    paymentIntentId: Types.ObjectId | null;
    paidAt: Date | null;
    /** True while the placement fee was collected through a sandbox checkout (never real money). */
    paymentSandbox: boolean;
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
        amountMinor: { type: Number, default: 0, min: 0, validate: Number.isInteger },
        paymentStatus: {
            type: String,
            enum: sponsorship_payment_statuses,
            default: "unpaid",
        },
        paymentIntentId: { type: Schema.Types.ObjectId, default: null },
        paidAt: { type: Date, default: null },
        paymentSandbox: { type: Boolean, default: true },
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
