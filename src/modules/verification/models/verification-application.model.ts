import { Schema, model, type Types } from "mongoose";
import {
    document_statuses,
    reference_statuses,
    vetting_statuses,
    verification_document_limit,
    verification_reference_limit,
    type DocumentStatus,
    type ReferenceStatus,
    type VettingStatus,
} from "@modules/verification/verification.constants.js";
import {
    verification_checks,
    type VerificationCheckKey,
    type VerificationCheckState,
} from "@modules/profile/models/client-profile.model.js";

/**
 * One **vetting application** (M8-T03, X-AUTH-03 + N-VET-01).
 *
 * The shape answers four decisions rather than taste:
 * - N-VET-01 **Q3**: reapplying writes a **new** row. A decided application is never edited, so the record
 *   of what was rejected stays readable and a decision cannot be quietly reversed.
 * - N-VET-01 **Q4**: `suspend` is a flag on a `rejected` row, not a sixth status (X-AUTH-03 names five).
 * - N-VET-01 **Q5**: `tier` is stored with the decision, and `completed_projects` is snapshotted at that
 *   moment, so "Proven" can be explained later even after other projects finish.
 * - X-AUTH-03 (1)/(2): the seven checks are per-key `{ state, by, at }`, so a passed check always says who
 *   passed it and when — the same seven keys the M7 read model already publishes.
 *
 * Documents are `mediaId` references, never copies (X-FILE-02, M7-T05 rule).
 */

export interface VerificationCheckEntry {
    readonly state: VerificationCheckState;
    readonly by?: Types.ObjectId;
    readonly at?: Date;
}

export interface VerificationDocumentRef {
    readonly mediaId: Types.ObjectId;
    readonly caption?: string;
    readonly addedBy: Types.ObjectId;
    readonly addedAt: Date;
    /** M8-T04: an attached file is `pending` until an analyst accepts or rejects it, with a reason. */
    readonly status: DocumentStatus;
    readonly reviewedBy?: Types.ObjectId;
    readonly reviewedAt?: Date;
    readonly reviewNote?: string;
}

export interface VerificationReference {
    readonly name: string;
    readonly company?: string;
    /** `pending` until an analyst verifies it; only `verified` counts towards Proven (N-VET-01 Q5). */
    readonly status: ReferenceStatus;
    readonly note?: string;
    readonly addedAt: Date;
}

export interface VerificationApplicationDoc {
    readonly _id: Types.ObjectId;
    /** The agency's key: the owner's user id (M7-T04/T10 make the agency the organisation). */
    readonly agencyUserId: Types.ObjectId;
    status: VettingStatus;
    tier: "listed" | "verified" | "proven";
    checks: Record<VerificationCheckKey, VerificationCheckState>;
    checkMeta: Partial<Record<VerificationCheckKey, VerificationCheckEntry>>;
    documents: VerificationDocumentRef[];
    references: VerificationReference[];
    affiliated?: boolean;
    affiliationNote?: string;
    /** Compare-and-set: every write names the version it started from. */
    version: number;
    submittedAt?: Date;
    decidedAt?: Date;
    decidedBy?: Types.ObjectId;
    /** Mandatory on `reject`, `more` and `suspend` (X-AUTH-03 (3)) and carried into the audit event. */
    decisionReason?: string;
    /** N-VET-01 Q4: a suspension is not a timed rejection, so it sets no reapply date. */
    suspended?: boolean;
    /** The staff member working this application (vetting triage), or null when nobody has taken it. */
    assigneeStaffId?: Types.ObjectId | null;
    /** N-VET-01 Q3 + X-AUTH-03 (3): `decidedAt + reapply_after_days` on a rejection. */
    reapplyEligibleAt?: Date;
    /** Snapshot at decision time (N-VET-01 Q5). */
    completedProjects?: number;
    createdAt: Date;
    updatedAt: Date;
}

const checkEntrySchema = new Schema<VerificationCheckEntry>(
    {
        state: { type: Number, required: true, enum: [0, 1, 2] },
        by: { type: Schema.Types.ObjectId, ref: "User" },
        at: { type: Date },
    },
    { _id: false },
);

const documentSchema = new Schema<VerificationDocumentRef>(
    {
        mediaId: { type: Schema.Types.ObjectId, ref: "Media", required: true },
        caption: { type: String, trim: true, maxlength: 160 },
        addedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
        addedAt: { type: Date, required: true, default: () => new Date() },
        status: { type: String, enum: document_statuses, required: true, default: "pending" },
        reviewedBy: { type: Schema.Types.ObjectId, ref: "StaffUser" },
        reviewedAt: { type: Date },
        reviewNote: { type: String, trim: true, maxlength: 300 },
    },
    { _id: false },
);

const referenceSchema = new Schema<VerificationReference>(
    {
        name: { type: String, required: true, trim: true, maxlength: 120 },
        company: { type: String, trim: true, maxlength: 120 },
        status: { type: String, enum: reference_statuses, required: true, default: "pending" },
        note: { type: String, trim: true, maxlength: 500 },
        addedAt: { type: Date, required: true, default: () => new Date() },
    },
    { _id: false },
);

const applicationSchema = new Schema<VerificationApplicationDoc>(
    {
        agencyUserId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        status: { type: String, enum: vetting_statuses, required: true, default: "new" },
        tier: {
            type: String,
            enum: ["listed", "verified", "proven"],
            required: true,
            default: "listed",
        },
        checks: {
            type: new Schema(
                Object.fromEntries(
                    verification_checks.map((key) => [
                        key,
                        { type: Number, enum: [0, 1, 2], required: true, default: 0 },
                    ]),
                ),
                { _id: false },
            ),
            required: true,
        },
        checkMeta: {
            type: new Schema(
                Object.fromEntries(verification_checks.map((key) => [key, checkEntrySchema])),
                { _id: false },
            ),
            default: {},
        },
        documents: { type: [documentSchema], default: [] },
        references: { type: [referenceSchema], default: [] },
        affiliated: { type: Boolean },
        affiliationNote: { type: String, trim: true, maxlength: 300 },
        version: { type: Number, required: true, default: 1, min: 1 },
        submittedAt: { type: Date },
        decidedAt: { type: Date },
        decidedBy: { type: Schema.Types.ObjectId, ref: "StaffUser" },
        decisionReason: { type: String, trim: true, maxlength: 500 },
        suspended: { type: Boolean, default: false },
        assigneeStaffId: { type: Schema.Types.ObjectId, ref: "StaffUser", default: null },
        reapplyEligibleAt: { type: Date },
        completedProjects: { type: Number, min: 0 },
        createdAt: { type: Date, required: true, default: () => new Date() },
        updatedAt: { type: Date, required: true, default: () => new Date() },
    },
    {
        collection: "verification_applications",
        timestamps: false,
        versionKey: false,
    },
);

// History for one agency, newest first (the admin queue opens on the latest).
applicationSchema.index({ agencyUserId: 1, createdAt: -1 });
// N-VET-01 Q2: at most **one** open application per agency, enforced by the database, not by a read.
applicationSchema.index(
    { agencyUserId: 1 },
    { unique: true, partialFilterExpression: { status: { $in: ["new", "review", "more"] } } },
);
// The staff queue pages by status, oldest first (X-AUTH-03 (3) implies a review order).
applicationSchema.index({ status: 1, submittedAt: 1 });

export const caps = {
    documents: verification_document_limit,
    references: verification_reference_limit,
} as const;

export const VerificationApplicationModel = model<VerificationApplicationDoc>(
    "VerificationApplication",
    applicationSchema,
);
