import { Schema, model, type Types } from "mongoose";

/**
 * One **draft** library feature (M9-T03).
 *
 * The library has two halves on purpose: staff edit these rows, and `publish` copies them into an immutable
 * `library_versions` row. Estimation never reads this collection — it reads a published version — so a
 * half-finished edit can never change an estimate or an estimate's history.
 *
 * Hours are PERT (optimistic / most likely / pessimistic) because that is what the estimation engine consumes;
 * the bound of 200 hours per value is RQ-19, not a new rule.
 */
export interface LibraryFeatureDoc {
    readonly _id: Types.ObjectId;
    readonly key: string;
    name: string;
    category: string;
    subcategory: string;
    specialization: string | null;
    hours: {
        optimistic: number;
        mostLikely: number;
        pessimistic: number;
    };
    mvp: boolean;
    /** Staff-maintained alternative words (English, Bangla, Banglish) used by brief mapping (N-MAP-01). */
    aliases: string[];
    version: number;
    createdBy?: Types.ObjectId;
    updatedBy?: Types.ObjectId;
    createdAt: Date;
    updatedAt: Date;
}

const featureSchema = new Schema<LibraryFeatureDoc>(
    {
        key: { type: String, required: true, unique: true, trim: true },
        name: { type: String, required: true, trim: true },
        category: { type: String, required: true, trim: true },
        subcategory: { type: String, required: true, trim: true },
        specialization: { type: String, default: null, trim: true },
        hours: {
            optimistic: { type: Number, required: true, min: 0, max: 200 },
            mostLikely: { type: Number, required: true, min: 0, max: 200 },
            pessimistic: { type: Number, required: true, min: 0, max: 200 },
        },
        mvp: { type: Boolean, required: true, default: false },
        aliases: { type: [String], default: [] },
        version: { type: Number, required: true, default: 1, min: 1 },
        createdBy: { type: Schema.Types.ObjectId, ref: "StaffUser" },
        updatedBy: { type: Schema.Types.ObjectId, ref: "StaffUser" },
    },
    { collection: "library_features", versionKey: false, timestamps: true },
);

export const LibraryFeatureModel = model<LibraryFeatureDoc>("LibraryFeature", featureSchema);
