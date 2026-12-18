import { Schema, model, type Types } from "mongoose";
import { legal_pages, type LegalPageKey } from "@modules/settings/legal.constants.js";

/**
 * One row per legal page. A published version is immutable and kept in `history`; the draft is the only editable
 * part. `draftRevision` is the compare-and-set counter for concurrent editors.
 */
export interface LegalPageDoc {
    readonly _id: Types.ObjectId;
    page: LegalPageKey;
    draft: { en: string; bn: string; savedAt: Date; savedBy: Types.ObjectId } | null;
    draftRevision: number;
    publishedVersion: number;
    history: {
        version: number;
        en: string;
        bn: string;
        publishedAt: Date;
        publishedBy: Types.ObjectId;
        note: string;
    }[];
}

const schema = new Schema<LegalPageDoc>(
    {
        page: { type: String, enum: legal_pages, required: true, unique: true },
        draft: {
            type: new Schema(
                {
                    en: { type: String, required: true, maxlength: 60_000 },
                    bn: { type: String, required: true, maxlength: 60_000 },
                    savedAt: { type: Date, required: true },
                    savedBy: { type: Schema.Types.ObjectId, required: true },
                },
                { _id: false },
            ),
            default: null,
        },
        draftRevision: { type: Number, default: 0 },
        publishedVersion: { type: Number, default: 0 },
        history: {
            type: [
                new Schema(
                    {
                        version: { type: Number, required: true },
                        en: { type: String, required: true },
                        bn: { type: String, required: true },
                        publishedAt: { type: Date, required: true },
                        publishedBy: { type: Schema.Types.ObjectId, required: true },
                        note: { type: String, default: "", maxlength: 300 },
                    },
                    { _id: false },
                ),
            ],
            default: [],
        },
    },
    { collection: "legal_pages", versionKey: false },
);

export const LegalPageModel = model<LegalPageDoc>("LegalPage", schema);
