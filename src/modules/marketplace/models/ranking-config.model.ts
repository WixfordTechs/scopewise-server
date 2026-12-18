import { Schema, model, type Types } from "mongoose";
import { fit_factors, type FitFactor } from "@modules/marketplace/ranking.constants.js";

/**
 * The saved ranking numbers (X-MKT-01: placeholders held in versioned config). One row. When it does not exist
 * the built-in defaults apply, so a fresh database ranks the way the owner approved. Changing it is a staff
 * action that bumps `version`; nothing here can make paid placement count, because sponsorship is not an input.
 */
export interface RankingConfigDoc {
    readonly _id: Types.ObjectId;
    readonly singleton: "ranking";
    version: number;
    weights: Record<FitFactor, number>;
    minimumFit: number;
    bestMatchFrom: number;
    updatedBy?: Types.ObjectId;
    updatedAt: Date;
}

const weightsSchema = Object.fromEntries(
    fit_factors.map((key) => [key, { type: Number, required: true, min: 0, max: 100 }]),
);

const schema = new Schema<RankingConfigDoc>(
    {
        singleton: { type: String, enum: ["ranking"], required: true, unique: true },
        version: { type: Number, required: true, min: 1 },
        weights: { type: new Schema({ ...weightsSchema }, { _id: false }), required: true },
        minimumFit: { type: Number, required: true, min: 0, max: 100 },
        bestMatchFrom: { type: Number, required: true, min: 0, max: 100 },
        updatedBy: { type: Schema.Types.ObjectId },
        updatedAt: { type: Date, required: true },
    },
    { collection: "marketplace_ranking_config", versionKey: false },
);

export const RankingConfigModel = model<RankingConfigDoc>("MarketplaceRankingConfig", schema);
