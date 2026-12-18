import { Schema, model, type Types } from "mongoose";
import { review_statuses, type ReviewStatus } from "@modules/delivery/delivery.constants.js";

/** X-MKT-03 + D-10/D-11: a verified client's review of the agency they hired. Starts `pending`. */
export interface ReviewDoc {
    readonly _id: Types.ObjectId;
    projectId: Types.ObjectId;
    clientId: Types.ObjectId;
    agencyId: Types.ObjectId;
    stars: number;
    text: string;
    status: ReviewStatus;
    previousStatus: ReviewStatus | null;
    moderationReason: string | null;
    createdAt: Date;
}

const schema = new Schema<ReviewDoc>(
    {
        projectId: { type: Schema.Types.ObjectId, required: true },
        clientId: { type: Schema.Types.ObjectId, required: true },
        agencyId: { type: Schema.Types.ObjectId, required: true, index: true },
        stars: { type: Number, required: true, min: 1, max: 5, validate: Number.isInteger },
        text: { type: String, required: true, trim: true, maxlength: 1000 },
        status: { type: String, enum: review_statuses, default: "pending" },
        previousStatus: { type: String, enum: [...review_statuses, null], default: null },
        moderationReason: { type: String, default: null, maxlength: 500 },
    },
    {
        collection: "marketplace_reviews",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
schema.index({ projectId: 1, clientId: 1 }, { unique: true });
schema.index({ status: 1, createdAt: -1 });

export const ReviewModel = model<ReviewDoc>("MarketplaceReview", schema);
