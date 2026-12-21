import { Schema, model, type Types } from "mongoose";
import {
    brief_languages,
    brief_statuses,
    type BriefLanguage,
    type BriefStatus,
} from "@modules/brief/brief.constants.js";

/**
 * One customer project brief (M9-T06).
 *
 * `userId` is the owner while the account lives. On erasure (DS-11) the client is **anonymised, not erased**: the
 * link is cut (`userId` becomes null, `anonymisedAt` is set) and the text stays, because the brief is the basis of
 * whatever was agreed with an agency. That is why `userId` is nullable and why the index is not unique.
 *
 * `purgeAfter` exists only on a draft: DS-11 deletes abandoned drafts after 12 months. A submitted brief has no
 * purge date — it lives until the account is erased.
 */
export interface BriefDoc {
    readonly _id: Types.ObjectId;
    userId: Types.ObjectId | null;
    text: string;
    language: BriefLanguage;
    status: BriefStatus;
    wordCount: number;
    charCount: number;
    version: number;
    purgeAfter: Date | null;
    submittedAt: Date | null;
    anonymisedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
}

const briefSchema = new Schema<BriefDoc>(
    {
        userId: { type: Schema.Types.ObjectId, ref: "User", default: null },
        text: { type: String, required: true, trim: true },
        language: { type: String, enum: brief_languages, required: true },
        status: { type: String, enum: brief_statuses, required: true, default: "draft" },
        wordCount: { type: Number, required: true, min: 0 },
        charCount: { type: Number, required: true, min: 0 },
        version: { type: Number, required: true, default: 1, min: 1 },
        purgeAfter: { type: Date, default: null },
        submittedAt: { type: Date, default: null },
        anonymisedAt: { type: Date, default: null },
    },
    { collection: "briefs", versionKey: false, timestamps: true },
);

// A customer reads their own briefs newest first with the _id tie-breaker used by cursor paging; the
// retention sweep reads drafts by purge date.
briefSchema.index({ userId: 1, createdAt: -1, _id: -1 });
briefSchema.index({ status: 1, purgeAfter: 1 });

export const BriefModel = model<BriefDoc>("Brief", briefSchema);
