import { Schema, model, type Types } from "mongoose";
import {
    task_kinds,
    task_statuses,
    type TaskKind,
    type TaskStatus,
} from "@modules/delivery/delivery.constants.js";

/**
 * One line of a project's backlog (R4-04). The agency keeps the backlog; the client may tick the tasks assigned to
 * it. `dueWeek` counts from the project start and is schedule data only, exactly like a milestone's due week.
 */
export interface TaskDoc {
    readonly _id: Types.ObjectId;
    projectId: Types.ObjectId;
    /** Set when the task belongs to one milestone; null when it is project-wide. */
    milestoneId: Types.ObjectId | null;
    title: string;
    status: TaskStatus;
    /** Who is expected to do it; null when the two sides have not said. */
    assignee: "client" | "agency" | null;
    dueWeek: number | null;
    kind: TaskKind;
    doneAt: Date | null;
    createdAt: Date;
}

const schema = new Schema<TaskDoc>(
    {
        projectId: { type: Schema.Types.ObjectId, required: true },
        milestoneId: { type: Schema.Types.ObjectId, default: null },
        title: { type: String, required: true, trim: true, maxlength: 200 },
        status: { type: String, enum: task_statuses, default: "todo" },
        assignee: { type: String, enum: ["client", "agency", null], default: null },
        dueWeek: { type: Number, default: null, min: 1, max: 260 },
        kind: { type: String, enum: task_kinds, default: "task" },
        doneAt: { type: Date, default: null },
    },
    {
        collection: "delivery_tasks",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
schema.index({ projectId: 1, createdAt: 1 });
// One import of the kickoff checklist per project: the titles are fixed, so a repeat cannot double it up.
schema.index(
    { projectId: 1, kind: 1, title: 1 },
    { unique: true, partialFilterExpression: { kind: "kickoff" } },
);

export const TaskModel = model<TaskDoc>("DeliveryTask", schema);
