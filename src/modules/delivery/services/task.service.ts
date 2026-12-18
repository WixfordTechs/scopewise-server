import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ForbiddenError, NotFoundError, ValidationError } from "@shared/errors/app.error.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { TaskModel, type TaskDoc } from "@modules/delivery/models/task.model.js";
import {
    backlogExport,
    type ExportFormat,
    type ExportShape,
} from "@modules/delivery/services/backlog-export.js";
import {
    kickoff_checklist,
    project_tasks_max,
    type TaskStatus,
} from "@modules/delivery/delivery.constants.js";

const oid = (value: string, what: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new NotFoundError(`${what} does not exist.`);
    return new Types.ObjectId(value);
};

const view = (doc: TaskDoc) => ({
    id: doc._id.toString(),
    title: doc.title,
    status: doc.status,
    assignee: doc.assignee,
    dueWeek: doc.dueWeek,
    kind: doc.kind,
    milestoneId: doc.milestoneId?.toString() ?? null,
    doneAt: doc.doneAt?.toISOString() ?? null,
});

/**
 * The project's backlog and kickoff checklist (R4-04). Both parties read it; the agency creates, edits and removes;
 * the client may tick a task that is assigned to the client. Nothing here touches money or milestone state.
 */
export class TaskService {
    constructor(private readonly audit: AuditService = auditService) {}

    /** Both sides read the backlog, oldest first, with the kickoff checklist at the top. */
    public async list(userId: string, projectId: string) {
        const project = await this.projectFor(userId, projectId);
        const rows = await TaskModel.find({ projectId: project._id })
            .sort({ kind: -1, createdAt: 1, _id: 1 })
            .limit(project_tasks_max)
            .lean()
            .exec();
        const milestones = await MilestoneModel.find({ projectId: project._id })
            .sort({ number: 1 })
            .select({ number: 1, scope: 1, dueWeek: 1, state: 1 })
            .lean()
            .exec();
        return {
            tasks: rows.map(view),
            /** The schedule is milestones and tasks read together, by the week each is expected (R4-04). */
            schedule: [
                ...milestones.map((m) => ({
                    kind: "milestone" as const,
                    id: m._id.toString(),
                    label: `${m.number}. ${m.scope}`,
                    state: m.state,
                    dueWeek: m.dueWeek ?? null,
                })),
                ...rows
                    .filter((t) => t.dueWeek !== null)
                    .map((t) => ({
                        kind: "task" as const,
                        id: t._id.toString(),
                        label: t.title,
                        state: t.status,
                        dueWeek: t.dueWeek,
                    })),
            ].sort((left, right) => (left.dueWeek ?? 0) - (right.dueWeek ?? 0)),
        };
    }

    /** The agency adds a task. Called with the agency's own id, so no one else can fill a backlog. */
    public async add(
        agencyId: string,
        projectId: string,
        input: {
            title: string;
            assignee?: "client" | "agency" | null;
            dueWeek?: number | null;
            milestoneId?: string | null;
        },
        session: ClientSession,
    ): Promise<string> {
        const project = await ProjectModel.findOne({
            _id: oid(projectId, "Project"),
            agencyId: oid(agencyId, "Agency"),
        })
            .session(session)
            .lean()
            .exec();
        if (!project) throw new NotFoundError("That project does not exist.");
        if (input.milestoneId) {
            const milestone = await MilestoneModel.exists({
                _id: oid(input.milestoneId, "Milestone"),
                projectId: project._id,
            }).session(session);
            if (!milestone) throw new NotFoundError("That milestone does not exist.");
        }
        const count = await TaskModel.countDocuments({ projectId: project._id }).session(session);
        if (count >= project_tasks_max) {
            throw new ValidationError(
                [{ field: "title", message: `A project holds up to ${project_tasks_max} tasks.` }],
                "This backlog is full.",
            );
        }
        const [doc] = await TaskModel.create(
            [
                {
                    projectId: project._id,
                    milestoneId: input.milestoneId ? oid(input.milestoneId, "Milestone") : null,
                    title: input.title,
                    assignee: input.assignee ?? null,
                    dueWeek: input.dueWeek ?? null,
                },
            ],
            { session },
        );
        return doc!._id.toString();
    }

    /**
     * Edits a task. The agency may change anything; the client may only move a task that is assigned to it between
     * todo, doing and done — the backlog stays the agency's to keep.
     */
    public async update(
        userId: string,
        id: string,
        input: {
            title?: string;
            assignee?: "client" | "agency" | null;
            dueWeek?: number | null;
            status?: TaskStatus;
        },
        session: ClientSession,
    ): Promise<void> {
        const task = await this.load(id, session);
        const project = await ProjectModel.findById(task.projectId).session(session).lean().exec();
        const clientSide = project?.clientId.toString() === userId;
        const agencySide = project?.agencyId?.toString() === userId;
        if (!project || (!clientSide && !agencySide)) {
            throw new NotFoundError("That task does not exist.");
        }
        if (clientSide) {
            const onlyStatus =
                input.status !== undefined &&
                input.title === undefined &&
                input.assignee === undefined &&
                input.dueWeek === undefined;
            if (!onlyStatus) throw new ForbiddenError("Only the agency keeps the backlog.");
            if (task.assignee !== "client") {
                throw new ForbiddenError("That task is not yours to tick.");
            }
        }
        await TaskModel.updateOne(
            { _id: task._id },
            {
                $set: {
                    ...(input.title !== undefined && { title: input.title }),
                    ...(input.assignee !== undefined && { assignee: input.assignee }),
                    ...(input.dueWeek !== undefined && { dueWeek: input.dueWeek }),
                    ...(input.status !== undefined && {
                        status: input.status,
                        doneAt: input.status === "done" ? new Date() : null,
                    }),
                },
            },
            { session },
        ).exec();
    }

    /** The agency removes a task that is no longer part of the work. A kickoff line stays: it is the record. */
    public async remove(userId: string, id: string, session: ClientSession): Promise<void> {
        const task = await this.load(id, session);
        const project = await ProjectModel.findOne({
            _id: task.projectId,
            agencyId: oid(userId, "Agency"),
        })
            .session(session)
            .lean()
            .exec();
        if (!project) throw new NotFoundError("That task does not exist.");
        if (task.kind === "kickoff") {
            throw new ForbiddenError("The kickoff checklist stays with the project.");
        }
        await TaskModel.deleteOne({ _id: task._id }, { session }).exec();
    }

    /**
     * Writes the kickoff checklist when the agreement locks (R4-04, draft §6). The unique index on the kickoff rows
     * makes a second call a no-op rather than a duplicate checklist.
     */
    public async writeKickoff(projectId: string, session: ClientSession): Promise<void> {
        if (!Types.ObjectId.isValid(projectId)) return;
        const project = await ProjectModel.findById(projectId).session(session).exec();
        if (!project?.agencyId) return;
        let written = 0;
        for (const title of kickoff_checklist) {
            const res = await TaskModel.updateOne(
                { projectId: project._id, kind: "kickoff", title },
                { $setOnInsert: { assignee: null, dueWeek: null, status: "todo" } },
                { upsert: true, session },
            ).exec();
            if (res.upsertedCount > 0) written += 1;
        }
        // A later lock (a new agreement version) finds the checklist already there and records nothing.
        if (written === 0) return;
        await this.audit.record(
            {
                event: "delivery.kickoff_written",
                targetType: "project",
                targetId: project._id,
                metadata: { tasks: written },
            },
            { session },
        );
    }

    /** The backlog as a file either party can take away (R4-08): CSV in a tool's column layout, or JSON. */
    public async export(
        userId: string,
        projectId: string,
        format: ExportFormat,
        shape: ExportShape,
    ) {
        const project = await this.projectFor(userId, projectId);
        const [tasks, milestones] = await Promise.all([
            TaskModel.find({ projectId: project._id })
                .sort({ kind: -1, createdAt: 1 })
                .lean()
                .exec(),
            MilestoneModel.find({ projectId: project._id }).sort({ number: 1 }).lean().exec(),
        ]);
        return backlogExport({ project: project.title, tasks, milestones, format, shape });
    }

    private async load(id: string, session: ClientSession): Promise<TaskDoc> {
        const task = await TaskModel.findById(oid(id, "Task")).session(session).lean().exec();
        if (!task) throw new NotFoundError("That task does not exist.");
        return task;
    }

    private async projectFor(userId: string, projectId: string) {
        const project = await ProjectModel.findById(oid(projectId, "Project")).lean().exec();
        const mine =
            project?.clientId.toString() === userId || project?.agencyId?.toString() === userId;
        if (!project || !mine) throw new NotFoundError("That project does not exist.");
        return project;
    }
}

export const taskService = new TaskService();
