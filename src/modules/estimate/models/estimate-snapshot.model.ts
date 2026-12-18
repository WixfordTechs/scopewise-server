import { createHash } from "node:crypto";
import { Schema, model, type Types } from "mongoose";
import type {
    EstimateDriverHours,
    EstimateRangeHours,
    EstimateRoleHours,
} from "@modules/estimate/estimate.engine.js";
import type { EstimatePrice } from "@modules/estimate/estimate.pricing.js";

/**
 * Immutable estimate snapshots (M9-T11, EST-10, RQ-06, N-AI-01, N-AI-02).
 *
 * A snapshot is what a number was shown from: the locked Scope Pack it was computed over, the published library
 * version and its checksum, the published rate card version (if any), the coefficients in force, and the engine's
 * output. Nothing edits a snapshot; a later estimate is a new numbered row and the previous one is marked
 * `superseded`. A partial unique index keeps at most one `current` snapshot per brief, like the Scope Pack.
 *
 * The row holds **no user id** (it belongs to a brief, which DS-11 anonymises on erasure) and dies with a draft
 * brief. `price` is the priced breakdown when a complete rate card was published at issue time, else `null` with the reason (N-RATE-01),
 * and the coefficients are stored with the numbers so an old estimate can be explained after a table change.
 */
export interface EstimateSnapshotDoc {
    readonly _id: Types.ObjectId;
    briefId: Types.ObjectId;
    number: number;
    status: "current" | "superseded";
    scopePackNumber: number;
    scopePackChecksum: string;
    libraryVersion: number;
    libraryChecksum: string;
    rateCardVersion: number | null;
    inputs: {
        featureKeys: string[];
        mvpKeys: string[];
        openQuestions: number;
        integ: string | null;
        answers: Record<string, string>;
    };
    risk: number;
    full: EstimateRangeHours;
    mvp: EstimateRangeHours;
    roles: EstimateRoleHours[];
    drivers: EstimateDriverHours[];
    timelineWeeks: [number, number];
    confidence: { score: number; level: string; gate: string; reason: string };
    price: EstimatePrice | null;
    priceBlocked: { row: string; reason: string } | null;
    coefficients: Record<string, unknown>;
    validityDays: number;
    issuedAt: Date;
    expiresAt: Date;
    supersededAt: Date | null;
    checksum: string;
    createdAt: Date;
}

const rangeSchema = new Schema<EstimateRangeHours>(
    {
        expectedHours: { type: Number, required: true },
        lowHours: { type: Number, required: true },
        highHours: { type: Number, required: true },
    },
    { _id: false, versionKey: false },
);

const snapshotSchema = new Schema<EstimateSnapshotDoc>(
    {
        briefId: { type: Schema.Types.ObjectId, ref: "Brief", required: true },
        number: { type: Number, required: true, min: 1 },
        status: { type: String, enum: ["current", "superseded"], required: true },
        scopePackNumber: { type: Number, required: true, min: 1 },
        scopePackChecksum: { type: String, required: true },
        libraryVersion: { type: Number, required: true, min: 1 },
        libraryChecksum: { type: String, required: true },
        rateCardVersion: { type: Number, default: null },
        inputs: { type: Schema.Types.Mixed, required: true },
        risk: { type: Number, required: true },
        full: { type: rangeSchema, required: true },
        mvp: { type: rangeSchema, required: true },
        roles: {
            type: [
                new Schema(
                    {
                        name: { type: String, required: true },
                        hours: { type: Number, required: true },
                    },
                    { _id: false, versionKey: false },
                ),
            ],
            default: [],
        },
        drivers: {
            type: [
                new Schema(
                    {
                        key: { type: String, required: true },
                        name: { type: String, required: true },
                        hours: { type: Number, required: true },
                    },
                    { _id: false, versionKey: false },
                ),
            ],
            default: [],
        },
        timelineWeeks: { type: [Number], required: true },
        confidence: { type: Schema.Types.Mixed, required: true },
        price: { type: Schema.Types.Mixed, default: null },
        priceBlocked: { type: Schema.Types.Mixed, default: null },
        coefficients: { type: Schema.Types.Mixed, required: true },
        validityDays: { type: Number, required: true, min: 1 },
        issuedAt: { type: Date, required: true },
        expiresAt: { type: Date, required: true },
        supersededAt: { type: Date, default: null },
        checksum: { type: String, required: true },
        createdAt: { type: Date, required: true, default: () => new Date() },
    },
    { collection: "estimate_snapshots", versionKey: false, timestamps: false },
);

snapshotSchema.index({ briefId: 1, number: 1 }, { unique: true });
snapshotSchema.index(
    { briefId: 1 },
    {
        unique: true,
        partialFilterExpression: { status: "current" },
        name: "one_current_snapshot_per_brief",
    },
);

export const EstimateSnapshotModel = model<EstimateSnapshotDoc>("EstimateSnapshot", snapshotSchema);

/**
 * What makes two snapshots "the same estimate": the same locked scope, library version and checksum, rate card
 * version, inputs and coefficients. If none of these moved, a second snapshot would be a duplicate.
 */
export const snapshotChecksum = (input: {
    scopePackChecksum: string;
    libraryVersion: number;
    libraryChecksum: string;
    rateCardVersion: number | null;
    inputs: EstimateSnapshotDoc["inputs"];
    coefficients: Record<string, unknown>;
}): string =>
    createHash("sha256")
        .update(
            JSON.stringify({
                scopePackChecksum: input.scopePackChecksum,
                libraryVersion: input.libraryVersion,
                libraryChecksum: input.libraryChecksum,
                rateCardVersion: input.rateCardVersion,
                featureKeys: [...input.inputs.featureKeys].sort(),
                mvpKeys: [...input.inputs.mvpKeys].sort(),
                openQuestions: input.inputs.openQuestions,
                integ: input.inputs.integ ?? "",
                answers: Object.entries(input.inputs.answers).sort(([left], [right]) =>
                    left.localeCompare(right),
                ),
                coefficients: input.coefficients,
            }),
        )
        .digest("hex");
