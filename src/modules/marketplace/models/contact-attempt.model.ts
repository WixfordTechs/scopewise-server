import { Schema, model, type Types } from "mongoose";

/**
 * How many times an agency has tried to put contact details where they are not allowed (D8). One row per agency,
 * counted outside the refused request's transaction so a refusal still leaves a trace. It stores a number and a
 * date, never the text that was refused.
 */
export interface ContactAttemptDoc {
    readonly _id: Types.ObjectId;
    agencyId: Types.ObjectId;
    count: number;
    lastAt: Date;
}

const schema = new Schema<ContactAttemptDoc>(
    {
        agencyId: { type: Schema.Types.ObjectId, required: true, unique: true },
        count: { type: Number, required: true, default: 0 },
        lastAt: { type: Date, required: true },
    },
    { collection: "marketplace_contact_attempts", versionKey: false },
);

export const ContactAttemptModel = model<ContactAttemptDoc>("MarketplaceContactAttempt", schema);
