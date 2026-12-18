import { Schema, model, type Types } from "mongoose";

/**
 * A **client** marketplace profile (M7-T02, approved as N-PROF-01 on 2026-12-15).
 *
 * Field list and visibility come from `M7_T01_PROFILE_DEFINITION_2026-12-15.md` §3: every field here is
 * either prototype parity, an approved decision, or one of the new fields the owner approved
 * (`bio`, `typicalBudgetBand`). Nothing else may be added without a decision row.
 *
 * Two deliberate absences:
 * - **No contact fields.** X-MSG-01 makes "no email/phone/handle before approval" a server-enforced
 *   promise, and Q5 of N-PROF-01 opens contact **per relationship** (a client ↔ the agency whose bid
 *   they approved), so contact data never lives on a profile.
 * - **No money.** `typicalBudgetBand` is a band, and it is staff-only; the queue's price rules are
 *   elsewhere and untouched.
 */

export const client_budget_bands = ["under_2l", "2l_5l", "5l_10l", "above_10l"] as const;
export type ClientBudgetBand = (typeof client_budget_bands)[number];

export const verification_statuses = [
    "not_started",
    "submitted",
    "in_review",
    "verified",
    "rejected",
    "more_info",
] as const;
export type VerificationStatus = (typeof verification_statuses)[number];

/** Prototype parity: the seven checks the admin vetting screen already names (M7 §5). */
export const verification_checks = [
    "identity",
    "team",
    "portfolio",
    "stack",
    "refs",
    "rates",
    "review",
] as const;
export type VerificationCheckKey = (typeof verification_checks)[number];

/** 0 = not checked, 1 = passed, 2 = submitted and awaiting review (admin prototype values). */
export type VerificationCheckState = 0 | 1 | 2;

export interface VerificationReadModel {
    readonly status: VerificationStatus;
    readonly tier: "listed" | "verified" | "proven";
    readonly checks: Readonly<Record<VerificationCheckKey, VerificationCheckState>>;
    readonly submittedAt?: Date;
    readonly reviewedAt?: Date;
    readonly reviewedBy?: Types.ObjectId;
    /**
     * M8 (N-VET-01): the mirror points at the application it reflects, so a reader can open the decision
     * without a second lookup, and a rejection can say why and until when reapplying is closed.
     */
    readonly applicationId?: Types.ObjectId;
    readonly decisionReason?: string;
    readonly reapplyEligibleAt?: Date;
    readonly suspended?: boolean;
}

export interface ClientProfileDoc {
    readonly _id: Types.ObjectId;
    readonly userId: Types.ObjectId;
    /** Incremented on every accepted change, so two devices cannot silently overwrite each other. */
    version: number;
    displayName: string;
    company?: string;
    country?: string;
    city?: string;
    /** Mirrors `users.preferences.timezone`; kept here so a public card needs one read. */
    timezone?: string;
    bio?: string;
    /** Staff-only (N-PROF-01 Q1): never returned on a public surface. */
    typicalBudgetBand?: ClientBudgetBand;
    verification: VerificationReadModel;
    createdAt: Date;
    updatedAt: Date;
}

const verificationSchema = new Schema<VerificationReadModel>(
    {
        status: {
            type: String,
            enum: verification_statuses,
            required: true,
            default: "not_started",
        },
        tier: {
            type: String,
            enum: ["listed", "verified", "proven"],
            required: true,
            default: "listed",
        },
        checks: {
            identity: { type: Number, enum: [0, 1, 2], default: 0 },
            team: { type: Number, enum: [0, 1, 2], default: 0 },
            portfolio: { type: Number, enum: [0, 1, 2], default: 0 },
            stack: { type: Number, enum: [0, 1, 2], default: 0 },
            refs: { type: Number, enum: [0, 1, 2], default: 0 },
            rates: { type: Number, enum: [0, 1, 2], default: 0 },
            review: { type: Number, enum: [0, 1, 2], default: 0 },
        },
        submittedAt: Date,
        reviewedAt: Date,
        reviewedBy: { type: Schema.Types.ObjectId },
        applicationId: { type: Schema.Types.ObjectId },
        decisionReason: { type: String, trim: true, maxlength: 500 },
        reapplyEligibleAt: Date,
        suspended: { type: Boolean },
    },
    { _id: false },
);

const clientProfileSchema = new Schema<ClientProfileDoc>(
    {
        userId: { type: Schema.Types.ObjectId, required: true, unique: true },
        version: { type: Number, required: true, default: 1, min: 1 },
        displayName: { type: String, required: true, trim: true, maxlength: 120 },
        company: { type: String, trim: true, maxlength: 120 },
        country: { type: String, trim: true, maxlength: 64 },
        city: { type: String, trim: true, maxlength: 64 },
        timezone: { type: String, trim: true, maxlength: 64 },
        bio: { type: String, trim: true, maxlength: 600 },
        typicalBudgetBand: { type: String, enum: client_budget_bands },
        verification: { type: verificationSchema, required: true, default: () => ({}) },
    },
    { timestamps: true, versionKey: false },
);

export const ClientProfileModel = model<ClientProfileDoc>(
    "ClientProfile",
    clientProfileSchema,
    "client_profiles",
);
