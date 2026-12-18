import { Schema, model, type Types } from "mongoose";

/**
 * The consent line shown on Quick Estimate capture (N-ADM-05 C-11, X-POL-01). One row, **never seeded**: engineering
 * does not write legal text. Until legal sets English and Bangla wording, capture is refused.
 */
export interface ConsentTextDoc {
    readonly _id: Types.ObjectId;
    readonly singleton: "consent";
    en: string;
    bn: string;
    /** Bumps on every save; stored on each lead so the wording a person agreed to can be shown later. */
    version: number;
    updatedBy?: Types.ObjectId;
    updatedAt: Date;
}

const schema = new Schema<ConsentTextDoc>(
    {
        singleton: { type: String, enum: ["consent"], default: "consent", unique: true },
        en: { type: String, required: true },
        bn: { type: String, required: true },
        version: { type: Number, required: true, min: 1 },
        updatedBy: { type: Schema.Types.ObjectId },
        updatedAt: { type: Date, required: true },
    },
    { collection: "consent_texts", versionKey: false, timestamps: false },
);

export const ConsentTextModel = model<ConsentTextDoc>("ConsentText", schema);
