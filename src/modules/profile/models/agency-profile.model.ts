import { Schema, model, type Types } from "mongoose";
import {
    verification_checks,
    verification_statuses,
    type VerificationReadModel,
} from "@modules/profile/models/client-profile.model.js";

/**
 * An **agency** marketplace profile (M7-T03, field list from N-PROF-01 / M7 §4).
 *
 * What lives here and why:
 * - `slug` is the public address the owner approved in Q2, unique by index. It is generated from the
 *   name on the first save and only changed on purpose, because changing it breaks every link that
 *   already points at the profile.
 * - `stack`, `domains`, `skills` hold **keys** from the admin-editable taxonomy (Q4), never labels, so
 *   re-labelling a category never rewrites a profile (M7 §6).
 * - `rateRange` and `references` are **staff-only** (Q6): they are part of the vetting record, so they
 *   carry their own visibility flag in the API mapper rather than being mixed into public output.
 * - Money is integer **minor units** in BDT (X-FIN-04): `minimumProjectMinor`, `rateRange.*Minor`.
 *
 * `portfolio` items are M7-T05's collection, and `documents`/`affiliated` belong to vetting (M8), so
 * neither is stored here yet.
 */

export const agency_tiers = ["listed", "verified", "proven"] as const;
export type AgencyTier = (typeof agency_tiers)[number];

export interface AgencyRateRange {
    readonly minMinor: number;
    readonly maxMinor: number;
}

export interface AgencyCapacity {
    readonly concurrentProjects: number;
    readonly availableFrom?: Date;
}

export interface AgencyProfileDoc {
    readonly _id: Types.ObjectId;
    readonly userId: Types.ObjectId;
    version: number;
    slug: string;
    agencyName: string;
    city?: string;
    country?: string;
    tier: AgencyTier;
    stack: string[];
    domains: string[];
    skills: string[];
    minimumProjectMinor?: number;
    rateRange?: AgencyRateRange;
    capacity?: AgencyCapacity;
    teamSize?: number;
    yearsActive?: number;
    summary?: string;
    verification: VerificationReadModel;
    createdAt: Date;
    updatedAt: Date;
}

const rateRangeSchema = new Schema<AgencyRateRange>(
    {
        minMinor: { type: Number, required: true, min: 0 },
        maxMinor: { type: Number, required: true, min: 0 },
    },
    { _id: false },
);

const capacitySchema = new Schema<AgencyCapacity>(
    {
        concurrentProjects: { type: Number, required: true, min: 1, max: 20 },
        availableFrom: Date,
    },
    { _id: false },
);

const verificationSchema = new Schema<VerificationReadModel>(
    {
        status: {
            type: String,
            enum: verification_statuses,
            required: true,
            default: "not_started",
        },
        tier: { type: String, enum: agency_tiers, required: true, default: "listed" },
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

const agencyProfileSchema = new Schema<AgencyProfileDoc>(
    {
        userId: { type: Schema.Types.ObjectId, required: true, unique: true },
        version: { type: Number, required: true, default: 1, min: 1 },
        // Public address: lowercase slug, unique. `slugify` keeps it URL-safe.
        slug: {
            type: String,
            required: true,
            unique: true,
            trim: true,
            lowercase: true,
            maxlength: 120,
        },
        agencyName: { type: String, required: true, trim: true, maxlength: 120 },
        city: { type: String, trim: true, maxlength: 64 },
        country: { type: String, trim: true, maxlength: 64 },
        tier: { type: String, enum: agency_tiers, required: true, default: "listed" },
        stack: { type: [String], default: [] },
        domains: { type: [String], default: [] },
        skills: { type: [String], default: [] },
        minimumProjectMinor: { type: Number, min: 0 },
        rateRange: { type: rateRangeSchema },
        capacity: { type: capacitySchema },
        teamSize: { type: Number, min: 1, max: 200 },
        yearsActive: { type: Number, min: 0, max: 60 },
        summary: { type: String, trim: true, maxlength: 1200 },
        verification: { type: verificationSchema, required: true, default: () => ({}) },
    },
    { timestamps: true, versionKey: false },
);

export const AgencyProfileModel = model<AgencyProfileDoc>(
    "AgencyProfile",
    agencyProfileSchema,
    "agency_profiles",
);
