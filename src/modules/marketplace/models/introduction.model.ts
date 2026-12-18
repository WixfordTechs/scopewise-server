import { Schema, model, type Types } from "mongoose";

/**
 * The record that a client and an agency were introduced on a project (R1-10; X-FIN-02 later hangs the fee on it).
 *
 * It is made once, when the client approves a connection with a shortlisted agency or hires one, whichever comes
 * first, and never changes after that: the unique `(projectId, agencyId)` index is what makes the command safe to
 * replay. Contact details may be shared only once a record exists. `fee` stays `not_charged` until the money
 * phase (R6) exists, so nothing here moves money.
 */
export interface IntroductionDoc {
    readonly _id: Types.ObjectId;
    projectId: Types.ObjectId;
    clientId: Types.ObjectId;
    agencyId: Types.ObjectId;
    bidId: Types.ObjectId;
    via: "connection" | "hire";
    /** The offer the client saw, copied so a later revision cannot change what the introduction was for. */
    offer: { amountMinor: number; weeks: number; version: number };
    fee: "not_charged";
    introducedAt: Date;
}

const schema = new Schema<IntroductionDoc>(
    {
        projectId: { type: Schema.Types.ObjectId, required: true },
        clientId: { type: Schema.Types.ObjectId, required: true },
        agencyId: { type: Schema.Types.ObjectId, required: true },
        bidId: { type: Schema.Types.ObjectId, required: true },
        via: { type: String, enum: ["connection", "hire"], required: true },
        offer: {
            type: new Schema(
                {
                    amountMinor: { type: Number, required: true },
                    weeks: { type: Number, required: true },
                    version: { type: Number, required: true },
                },
                { _id: false },
            ),
            required: true,
        },
        fee: { type: String, enum: ["not_charged"], default: "not_charged" },
        introducedAt: { type: Date, default: () => new Date() },
    },
    { collection: "marketplace_introductions", versionKey: false },
);
schema.index({ projectId: 1, agencyId: 1 }, { unique: true });
schema.index({ agencyId: 1, introducedAt: -1 });
schema.index({ clientId: 1, introducedAt: -1 });

export const IntroductionModel = model<IntroductionDoc>("MarketplaceIntroduction", schema);
