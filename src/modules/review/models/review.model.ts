import { Schema, model, type Types } from "mongoose";

/**
 * A ReviewRequest: a staff review of a submitted scope and its indicative estimate.
 *
 * Every field below is backed by an approved decision (PRODUCT_DECISIONS.md, owner Mahin,
 * 2026-12-14) — the decision IDs are cited so a later change can be traced:
 *
 * - `status`      RQ-01: exactly `open`, `approved`, `returned`; wire values are lowercase.
 * - transitions   RQ-02: `open → approved|returned`; both terminal in this phase (no reopen).
 * - `ownerId`     RQ-03 + X-RBAC-02 option (a): assignment never grants access; reassigning
 *                 another analyst needs `approve`.
 * - `items`       RQ-04/RQ-05: editable only while `open`; integers with `O ≤ M ≤ P`;
 *                 RQ-19 caps at 200 h per item and 2000 h per review.
 * - `estimate`    RQ-06 + X-FIN-04: server-owned, immutable; money as integer minor units, BDT.
 * - `version`     RQ-08: numeric, required on every mutation; a stale value is `VERSION_CONFLICT`.
 * - `slaDueAt`    RQ-13: nullable and policy-free in this phase.
 * - snapshots     RQ-17: client/project references *plus* an immutable display snapshot, so the
 *                 record still reads correctly after a rename or deletion.
 */

export const review_statuses = ["open", "approved", "returned"] as const;
export type ReviewStatus = (typeof review_statuses)[number];

export const review_item_statuses = ["confirmed", "assumed", "excluded", "review"] as const;
export type ReviewItemStatus = (typeof review_item_statuses)[number];

export const review_types = ["medium", "custom", "scope"] as const;
export type ReviewType = (typeof review_types)[number];

export const review_languages = ["en", "bn"] as const;
export type ReviewLanguage = (typeof review_languages)[number];

export interface ReviewHours {
    readonly o: number;
    readonly m: number;
    readonly p: number;
}

export interface ReviewScopeItem {
    /** Client-stable id so an edit can be matched without relying on array order. */
    readonly itemId: string;
    /** `null` = custom feature (no Feature Library key yet, RQ-04). */
    readonly featureKey: string | null;
    readonly name: string;
    readonly status: ReviewItemStatus;
    readonly note?: string;
    readonly hours?: ReviewHours;
}

/** Money is stored as integer minor units with its currency (X-FIN-04, BDT-only launch). */
export interface ReviewEstimate {
    readonly buildHours: number;
    readonly lowMinor: number;
    readonly highMinor: number;
    readonly currency: "BDT";
}

export interface ReviewClientSnapshot {
    readonly name?: string;
    readonly company?: string;
}

export interface ReviewProjectSnapshot {
    readonly title: string;
}

export interface ReviewDoc {
    readonly _id: Types.ObjectId;
    /** Human reference shown to staff (e.g. `R-2041`); unique, never used as the API id. */
    reference: string;
    status: ReviewStatus;
    /** Incremented on every accepted mutation (RQ-08). */
    version: number;
    ownerId?: Types.ObjectId;
    type: ReviewType;
    /** 0–100, stored as supplied by the estimation source (RQ-06); the API never derives it. */
    confidence: number;
    language: ReviewLanguage;
    brief: string;
    clientRef?: Types.ObjectId;
    projectRef?: Types.ObjectId;
    clientSnapshot: ReviewClientSnapshot;
    projectSnapshot: ReviewProjectSnapshot;
    items: ReviewScopeItem[];
    openQuestions: string[];
    answeredQuestions: string[];
    note: string;
    estimate: ReviewEstimate;
    /**
     * N-EST-01 (approved 2026-12-15, option c): true once the hours behind the estimate were edited.
     *
     * The stored estimate stays exactly as supplied (RQ-06) and is never recalculated here, so this
     * flag is the record's own admission that the price predates its hours. It is not cleared by a
     * further edit: only a fresh estimate can make the two agree again (P3 server-side recompute).
     */
    estimateStale?: boolean;
    slaDueAt?: Date;
    closedAt?: Date;
    closedBy?: Types.ObjectId;
    /** Why it went back to the client (RQ-07: a return requires a note). */
    returnNote?: string;
    /** The staff member who made it; absent when the estimate routed it here by itself (R7-03). */
    createdBy?: Types.ObjectId;
    /** Set when the review was routed from a customer's estimate: which brief and which estimate snapshot. */
    briefRef?: Types.ObjectId;
    snapshotRef?: Types.ObjectId;
    createdAt: Date;
    updatedAt: Date;
}

const hoursSchema = new Schema<ReviewHours>(
    {
        o: { type: Number, required: true, min: 0 },
        m: { type: Number, required: true, min: 0 },
        p: { type: Number, required: true, min: 0 },
    },
    { _id: false },
);

const scopeItemSchema = new Schema<ReviewScopeItem>(
    {
        itemId: { type: String, required: true, trim: true, maxlength: 64 },
        featureKey: { type: String, default: null, trim: true, maxlength: 64 },
        name: { type: String, required: true, trim: true, maxlength: 200 },
        status: { type: String, enum: review_item_statuses, required: true },
        note: { type: String, trim: true, maxlength: 1000 },
        hours: hoursSchema,
    },
    { _id: false },
);

const estimateSchema = new Schema<ReviewEstimate>(
    {
        buildHours: { type: Number, required: true, min: 0 },
        lowMinor: { type: Number, required: true, min: 0 },
        highMinor: { type: Number, required: true, min: 0 },
        currency: { type: String, enum: ["BDT"], required: true },
    },
    { _id: false },
);

const reviewSchema = new Schema<ReviewDoc>(
    {
        reference: { type: String, required: true, trim: true, maxlength: 32 },
        status: { type: String, enum: review_statuses, required: true, default: "open" },
        version: { type: Number, required: true, default: 1, min: 1 },
        ownerId: { type: Schema.Types.ObjectId },
        type: { type: String, enum: review_types, required: true },
        confidence: { type: Number, required: true, min: 0, max: 100 },
        language: { type: String, enum: review_languages, required: true },
        brief: { type: String, required: true, trim: true, maxlength: 20_000 },
        clientRef: { type: Schema.Types.ObjectId },
        projectRef: { type: Schema.Types.ObjectId },
        clientSnapshot: {
            name: { type: String, trim: true, maxlength: 200 },
            company: { type: String, trim: true, maxlength: 200 },
        },
        projectSnapshot: {
            title: { type: String, required: true, trim: true, maxlength: 200 },
        },
        items: { type: [scopeItemSchema], default: [] },
        openQuestions: { type: [String], default: [] },
        answeredQuestions: { type: [String], default: [] },
        note: { type: String, trim: true, maxlength: 4000, default: "" },
        estimate: { type: estimateSchema, required: true },
        estimateStale: { type: Boolean, default: false },
        slaDueAt: { type: Date },
        closedAt: { type: Date },
        closedBy: { type: Schema.Types.ObjectId },
        returnNote: { type: String, trim: true, maxlength: 2000 },
        createdBy: { type: Schema.Types.ObjectId },
        briefRef: { type: Schema.Types.ObjectId },
        snapshotRef: { type: Schema.Types.ObjectId },
    },
    {
        collection: "reviews",
        timestamps: true,
        versionKey: false,
    },
);

// The human reference is unique; the API id stays the ObjectId string (N-DATA-01a).
reviewSchema.index({ reference: 1 }, { unique: true });
// One routed review per estimate snapshot: routing the same snapshot twice finds the first.
reviewSchema.index(
    { snapshotRef: 1 },
    { unique: true, partialFilterExpression: { snapshotRef: { $exists: true } } },
);
reviewSchema.index({ briefRef: 1, createdAt: -1 }, { sparse: true });

// Queue list: `status` filter, `createdAt` order with the `_id` tie-breaker (RQ-14, N-DATA-02).
reviewSchema.index({ status: 1, createdAt: 1, _id: 1 });
// "Assigned to me" (RQ-16) and owner changes.
reviewSchema.index({ ownerId: 1, status: 1, createdAt: 1 });
// Tab counts by review type (medium / custom / scope).
reviewSchema.index({ status: 1, type: 1 });
// Bounded search over the approved fields only, never the brief (RQ-15).
reviewSchema.index({ "clientSnapshot.name": 1 });
reviewSchema.index({ "clientSnapshot.company": 1 });
reviewSchema.index({ "projectSnapshot.title": 1 });

export const ReviewModel = model<ReviewDoc>("Review", reviewSchema);
