import { Schema, model, type Types } from "mongoose";

/** X-MKT-02: one acceptance records the NDA version, the time and the user. Staff can read it, never edit it. */
export interface NdaAcceptanceDoc {
    readonly _id: Types.ObjectId;
    projectId: Types.ObjectId;
    userId: Types.ObjectId;
    version: number;
    acceptedAt: Date;
}

const schema = new Schema<NdaAcceptanceDoc>(
    {
        projectId: { type: Schema.Types.ObjectId, required: true },
        userId: { type: Schema.Types.ObjectId, required: true },
        version: { type: Number, required: true, min: 1 },
        acceptedAt: { type: Date, default: () => new Date() },
    },
    { collection: "marketplace_nda_acceptances", versionKey: false },
);
schema.index({ projectId: 1, userId: 1 }, { unique: true });
schema.index({ acceptedAt: -1 });

export const NdaAcceptanceModel = model<NdaAcceptanceDoc>("MarketplaceNdaAcceptance", schema);
