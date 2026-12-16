import { Schema, model, type Types } from "mongoose";

/**
 * One **published** library version (M9-T03, N-AI-02).
 *
 * Immutable: the snapshot of every feature is copied in, so an estimate made against version 4 can always be
 * explained with the hours version 4 actually carried — even after staff change the draft a dozen times. The
 * checksum lets the screen say honestly whether the draft differs from what is published, without comparing
 * rows field by field.
 */
export interface LibraryVersionFeature {
    readonly key: string;
    readonly name: string;
    readonly category: string;
    readonly subcategory: string;
    readonly specialization: string | null;
    readonly hours: {
        readonly optimistic: number;
        readonly mostLikely: number;
        readonly pessimistic: number;
    };
    readonly mvp: boolean;
    /** Absent on versions published before aliases existed; read as empty. */
    readonly aliases?: readonly string[];
}

export interface LibraryVersionDoc {
    readonly _id: Types.ObjectId;
    readonly version: number;
    readonly features: readonly LibraryVersionFeature[];
    readonly itemCount: number;
    readonly checksum: string;
    readonly note: string | null;
    readonly publishedBy: Types.ObjectId;
    readonly publishedAt: Date;
}

const versionFeatureSchema = new Schema<LibraryVersionFeature>(
    {
        key: { type: String, required: true },
        name: { type: String, required: true },
        category: { type: String, required: true },
        subcategory: { type: String, required: true },
        specialization: { type: String, default: null },
        hours: {
            optimistic: { type: Number, required: true },
            mostLikely: { type: Number, required: true },
            pessimistic: { type: Number, required: true },
        },
        mvp: { type: Boolean, required: true },
        aliases: { type: [String], default: [] },
    },
    { _id: false, versionKey: false },
);

const versionSchema = new Schema<LibraryVersionDoc>(
    {
        version: { type: Number, required: true, unique: true, min: 1 },
        features: { type: [versionFeatureSchema], required: true },
        itemCount: { type: Number, required: true, min: 0 },
        checksum: { type: String, required: true },
        note: { type: String, default: null },
        publishedBy: { type: Schema.Types.ObjectId, ref: "StaffUser", required: true },
        publishedAt: { type: Date, required: true, default: () => new Date() },
    },
    { collection: "library_versions", versionKey: false, timestamps: false },
);

// Newest first is how every reader asks for history.
versionSchema.index({ publishedAt: -1 });

export const LibraryVersionModel = model<LibraryVersionDoc>("LibraryVersion", versionSchema);
