import { describe, expect, it } from "vitest";
import { backlogExport } from "@modules/delivery/services/backlog-export.js";
import type { TaskDoc } from "@modules/delivery/models/task.model.js";
import { Types } from "mongoose";

/** R4-08: the backlog file keeps its facts in a tool's own column layout, and CSV is quoted the way CSV requires. */
const milestoneId = new Types.ObjectId();
const task = (over: Partial<TaskDoc>): TaskDoc =>
    ({
        _id: new Types.ObjectId(),
        projectId: new Types.ObjectId(),
        milestoneId: null,
        title: "Write it",
        status: "todo",
        assignee: null,
        dueWeek: null,
        kind: "task",
        doneAt: null,
        createdAt: new Date(),
        ...over,
    }) as TaskDoc;

const milestones = [{ _id: milestoneId, number: 1, scope: "Booking flow" }];

describe("backlog export", () => {
    it("writes CSV with the plain headings, quoting only what has to be quoted", () => {
        const file = backlogExport({
            project: "Clinic booking",
            tasks: [
                task({
                    title: 'Write the "booking" API, v2',
                    status: "doing",
                    assignee: "agency",
                    dueWeek: 3,
                    milestoneId,
                }),
                task({ title: "A plain task" }),
            ],
            milestones,
            format: "csv",
            shape: "plain",
        });
        expect(file.filename).toBe("clinic-booking-backlog-plain.csv");
        expect(file.contentType).toBe("text/csv");
        expect(file.content.split("\r\n")[0]).toBe("Title,Status,Assignee,Due week,Milestone");
        expect(file.content).toContain(
            '"Write the ""booking"" API, v2",doing,agency,3,1. Booking flow',
        );
        expect(file.content).toContain("A plain task,todo,,,");
        expect(file.content.endsWith("\r\n")).toBe(true);
    });

    it("renames the columns for each tool without changing the facts", () => {
        const tasks = [task({ title: "Write it", status: "done", assignee: "client", dueWeek: 2 })];
        const jira = backlogExport({
            project: "P",
            tasks,
            milestones,
            format: "csv",
            shape: "jira",
        });
        expect(jira.content.split("\r\n")[0]).toBe("Summary,Issue Type,Status,Assignee,Due week");
        expect(jira.content.split("\r\n")[1]).toBe("Write it,Task,done,client,2");
        const clickup = backlogExport({
            project: "P",
            tasks,
            milestones,
            format: "csv",
            shape: "clickup",
        });
        expect(clickup.content.split("\r\n")[0]).toBe("Name,Status,Assignee,Due week,Milestone");
    });

    it("writes JSON with the same facts, including what a CSV column cannot carry", () => {
        const done = new Date("2026-12-16T10:00:00.000Z");
        const file = backlogExport({
            project: "Clinic booking",
            tasks: [task({ kind: "kickoff", status: "done", doneAt: done, title: "Kickoff call" })],
            milestones,
            format: "json",
            shape: "plain",
        });
        expect(file.filename).toBe("clinic-booking-backlog.json");
        expect(file.contentType).toBe("application/json");
        expect(JSON.parse(file.content)).toEqual({
            project: "Clinic booking",
            tasks: [
                {
                    title: "Kickoff call",
                    status: "done",
                    assignee: "",
                    dueWeek: "",
                    milestone: "",
                    kind: "kickoff",
                    doneAt: done.toISOString(),
                },
            ],
        });
    });
});
