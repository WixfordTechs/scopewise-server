import { createHash } from "node:crypto";
import { Schema, model, type Types } from "mongoose";
import {
    scope_item_statuses,
    type ScopeFeature,
    type ScopeItem,
    type ScopeOpenQuestion,
} from "@modules/scope/scope.derive.js";

/**
 * Scope Pack versions (M9-T10): the numbered, locked document a customer confirms.
 *
 * A row is **immutable once written** — the snapshot of answers, scope items, features and open questions the
 * customer confirmed at that moment. Changing the scope does not edit `v01`; confirming again writes `v02` and
 * marks `v01` `superseded`. A partial unique index on `(briefId)` where `status: "locked"` means the database
 * itself refuses two current packs for one brief, so "which version is live" cannot be guessed wrong.
 *
 * The row carries no user id (it belongs to a brief, which DS-11 anonymises on erasure), and it is deleted only
 * with the draft brief it came from.
 */
export interface ScopePackDoc {
    readonly _id: Types.ObjectId;
    briefId: Types.ObjectId;
    number: number;
    status: "locked" | "superseded";
    answers: Record<string, string>;
    items: ScopeItem[];
    features: ScopeFeature[];
    openQuestions: ScopeOpenQuestion[];
    checksum: string;
    lockedAt: Date;
    supersededAt: Date | null;
    createdAt: Date;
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

const scopePackSchema = new Schema<ScopePackDoc>(
    {
        briefId: { type: Schema.Types.ObjectId, ref: "Brief", required: true },
        number: { type: Number, required: true, min: 1 },
        status: { type: String, enum: ["locked", "superseded"], required: true },
        answers: { type: Schema.Types.Mixed, default: {} },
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
        checksum: { type: String, required: true },
        lockedAt: { type: Date, required: true },
        supersededAt: { type: Date, default: null },
        createdAt: { type: Date, required: true, default: () => new Date() },
    },
    { collection: "scope_packs", versionKey: false, timestamps: false },
);

scopePackSchema.index({ briefId: 1, number: 1 }, { unique: true });
scopePackSchema.index(
    { briefId: 1 },
    {
        unique: true,
        partialFilterExpression: { status: "locked" },
        name: "one_locked_pack_per_brief",
    },
);

export const ScopePackModel = model<ScopePackDoc>("ScopePack", scopePackSchema);

/** `v01`, `v02`… — the label the prototype shows, kept out of the DB so it cannot be stored wrong. */
export const packLabel = (number: number): string => `v${String(number).padStart(2, "0")}`;

/**
 * The checksum a "did anything change?" answer rests on: the answers plus the derived scope, canonically ordered.
 * Names are included because a published library rename changes the document the customer confirms.
 */
export const packChecksum = (input: {
    answers: Record<string, string>;
    items: readonly ScopeItem[];
    features: readonly ScopeFeature[];
    openQuestions: readonly ScopeOpenQuestion[];
}): string => {
    const canonical = {
        answers: Object.entries(input.answers)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, value]) => [key, value]),
        items: input.items.map((item) => [
            item.itemId,
            item.featureKey ?? "",
            item.name,
            item.status,
            item.questionId,
            item.note ?? "",
            item.mvp ? 1 : 0,
        ]),
        features: input.features.map((feature) => [feature.key, feature.mvp ? 1 : 0]),
        openQuestions: input.openQuestions.map((question) => [question.questionId, question.text]),
    };
    return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
};
