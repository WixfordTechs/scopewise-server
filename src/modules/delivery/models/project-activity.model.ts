import { Schema, model, type Types } from "mongoose";

export const activity_kinds = [
    "hired",
    "plan_proposed",
    "plan_accepted",
    "agreement_created",
    "agreement_accepted",
    "agreement_locked",
    "milestone_submitted",
    "milestone_approved",
    "changes_requested",
    "change_raised",
    "change_decided",
    "dispute_opened",
    "project_closed",
    "project_cancelled",
] as const;
export type ActivityKind = (typeof activity_kinds)[number];

/**
 * One line of a project's history (R4-09). Append-only: written in the same transaction as the change it describes
 * and never edited. The text is plain and shared by both parties, so it never carries a private note or a contact.
 */
export interface ProjectActivityDoc {
    readonly _id: Types.ObjectId;
    projectId: Types.ObjectId;
    actor: "client" | "agency" | "system";
    kind: ActivityKind;
    text: string;
    refId: string | null;
    at: Date;
}

const schema = new Schema<ProjectActivityDoc>(
    {
        projectId: { type: Schema.Types.ObjectId, required: true },
        actor: { type: String, enum: ["client", "agency", "system"], required: true },
        kind: { type: String, enum: activity_kinds, required: true },
        text: { type: String, required: true, maxlength: 300 },
        refId: { type: String, default: null },
        at: { type: Date, required: true, default: () => new Date() },
    },
    { collection: "project_activity", versionKey: false },
);
schema.index({ projectId: 1, at: -1, _id: -1 });

export const ProjectActivityModel = model<ProjectActivityDoc>("ProjectActivity", schema);
