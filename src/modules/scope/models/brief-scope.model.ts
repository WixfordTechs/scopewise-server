import { Schema, model, type Types } from "mongoose";
import {
    scope_item_statuses,
    type ScopeFeature,
    type ScopeItem,
    type ScopeOpenQuestion,
} from "@modules/scope/scope.derive.js";

/**
 * One brief's answers **and** the scope derived from them (M9-T09).
 *
 * Kept in one document on purpose: a derivation that does not match the answers it came from is worse than no
 * derivation, and one document written in one operation makes that impossible. `version` is the compare-and-set
 * the client holds; `answers` is what the customer chose, `items`/`features`/`openQuestions` is what the server
 * derived from it.
 *
 * The row carries no user id: it belongs to a brief, and a brief is what DS-11 anonymises on erasure. When a draft
 * brief is deleted or purged, its scope row goes with it (see `brief.service.ts`).
 */
export interface BriefScopeDoc {
    readonly _id: Types.ObjectId;
    briefId: Types.ObjectId;
    answers: Record<string, string>;
    version: number;
    items: ScopeItem[];
    features: ScopeFeature[];
    openQuestions: ScopeOpenQuestion[];
    derivedAt: Date;
    updatedAt: Date;
}

const itemSchema = new Schema<ScopeItem>(
    {
        itemId: { type: String, required: true },
        featureKey: { type: String, default: null },
        name: { type: String, required: true },
        status: { type: String, enum: scope_item_statuses, required: true },
        questionId: { type: String, required: true },
        note: { type: String, default: null },
        mvp: { type: Boolean, required: true, default: false },
    },
    { _id: false, versionKey: false },
);

const scopeSchema = new Schema<BriefScopeDoc>(
    {
        briefId: { type: Schema.Types.ObjectId, ref: "Brief", required: true, unique: true },
        // A plain object, not a Mongoose Map: reads hand it straight back without unwrapping.
        answers: { type: Schema.Types.Mixed, default: {} },
        version: { type: Number, required: true, default: 0, min: 0 },
        items: { type: [itemSchema], default: [] },
        features: {
            type: [
                new Schema(
                    {
                        key: { type: String, required: true },
                        mvp: { type: Boolean, required: true },
                    },
                    { _id: false, versionKey: false },
                ),
            ],
            default: [],
        },
        openQuestions: {
            type: [
                new Schema(
                    {
                        questionId: { type: String, required: true },
                        text: { type: String, required: true },
                    },
                    { _id: false, versionKey: false },
                ),
            ],
            default: [],
        },
        derivedAt: { type: Date, required: true, default: () => new Date() },
        updatedAt: { type: Date, required: true, default: () => new Date() },
    },
    { collection: "brief_scopes", versionKey: false, timestamps: false },
);

export const BriefScopeModel = model<BriefScopeDoc>("BriefScope", scopeSchema);
