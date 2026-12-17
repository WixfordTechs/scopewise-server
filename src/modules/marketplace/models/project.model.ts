import { Schema, model, type Types } from "mongoose";
import {
    plan_statuses,
    project_statuses,
    type PlanStatus,
    type ProjectStatus,
} from "@modules/marketplace/marketplace.constants.js";

/** A client's marketplace project, as moderation sees it. Money is integer BDT minor units (X-FIN-04). */
export interface ProjectDoc {
    readonly _id: Types.ObjectId;
    clientId: Types.ObjectId;
    title: string;
    budgetMinor: number;
    status: ProjectStatus;
    /** The state a hold came from, so a release returns to it. */
    heldFrom: ProjectStatus | null;
    moderationReason: string | null;
    scope: string[];
    /** Taxonomy keys the client asked for; they feed the fit score and nothing else (X-MKT-01). */
    stack: string[];
    domains: string[];
    /** How long the client hopes the work takes; null when they did not say. */
    desiredWeeks: number | null;
    /** Why a closed project closed: finished with an agency, or withdrawn by the client before any hire. */
    closedReason: "completed" | "cancelled" | null;
    /** The brief this project was made from; null for a project typed in by hand. */
    briefId: Types.ObjectId | null;
    /** The Scope Pack version that was locked when the project was published. */
    scopePackNumber: number | null;
    /** The agency that was hired (set by the bid flow); null while no one is. */
    agencyId: Types.ObjectId | null;
    planStatus: PlanStatus;
    hiredAt: Date | null;
    /** Bumped when a change request is approved (D-01). */
    scopeVersion: number;
    /** Touched by every shortlist so two at once on one project conflict and the cap of three holds (M11-T05). */
    shortlistRev?: number;
    postedAt: Date;
    createdAt: Date;
}

const schema = new Schema<ProjectDoc>(
    {
        clientId: { type: Schema.Types.ObjectId, required: true, index: true },
        title: { type: String, required: true, trim: true, maxlength: 200 },
        budgetMinor: { type: Number, required: true, min: 0, validate: Number.isInteger },
        status: { type: String, enum: project_statuses, default: "draft" },
        heldFrom: { type: String, enum: [...project_statuses, null], default: null },
        moderationReason: { type: String, default: null, maxlength: 500 },
        scope: { type: [String], default: [] },
        stack: { type: [String], default: [] },
        domains: { type: [String], default: [] },
        desiredWeeks: { type: Number, default: null, min: 1, max: 260 },
        closedReason: { type: String, enum: ["completed", "cancelled"], default: null },
        briefId: { type: Schema.Types.ObjectId, default: null },
        scopePackNumber: { type: Number, default: null },
        agencyId: { type: Schema.Types.ObjectId, default: null },
        planStatus: { type: String, enum: plan_statuses, default: "none" },
        hiredAt: { type: Date, default: null },
        scopeVersion: { type: Number, default: 1, min: 1 },
        shortlistRev: { type: Number, default: 0 },
        postedAt: { type: Date, default: () => new Date() },
    },
    {
        collection: "marketplace_projects",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
schema.index({ postedAt: -1, _id: -1 });
// Browse: open projects, newest first, with the stack, domain and budget filters read from the same range.
schema.index({ status: 1, agencyId: 1, postedAt: -1, _id: -1 });
schema.index({ stack: 1, status: 1 });
schema.index({ domains: 1, status: 1 });

export const ProjectModel = model<ProjectDoc>("MarketplaceProject", schema);
