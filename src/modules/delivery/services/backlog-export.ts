import type { TaskDoc } from "@modules/delivery/models/task.model.js";

/** R4-08: the shapes a backlog is exported in. `plain` is our own; the rest are column layouts the tools import. */
export const export_shapes = ["plain", "jira", "linear", "clickup", "asana"] as const;
export type ExportShape = (typeof export_shapes)[number];
export const export_formats = ["csv", "json"] as const;
export type ExportFormat = (typeof export_formats)[number];

interface ExportRow {
    readonly title: string;
    readonly status: string;
    readonly assignee: string;
    readonly dueWeek: string;
    readonly milestone: string;
}

/** The column layout each tool expects: the same facts in its own order and with its own headings. */
const shapes: Readonly<
    Record<ExportShape, readonly { heading: string; value: (row: ExportRow) => string }[]>
> = {
    plain: [
        { heading: "Title", value: (row) => row.title },
        { heading: "Status", value: (row) => row.status },
        { heading: "Assignee", value: (row) => row.assignee },
        { heading: "Due week", value: (row) => row.dueWeek },
        { heading: "Milestone", value: (row) => row.milestone },
    ],
    jira: [
        { heading: "Summary", value: (row) => row.title },
        { heading: "Issue Type", value: () => "Task" },
        { heading: "Status", value: (row) => row.status },
        { heading: "Assignee", value: (row) => row.assignee },
        { heading: "Due week", value: (row) => row.dueWeek },
    ],
    linear: [
        { heading: "Title", value: (row) => row.title },
        { heading: "Status", value: (row) => row.status },
        { heading: "Assignee", value: (row) => row.assignee },
        { heading: "Due week", value: (row) => row.dueWeek },
        { heading: "Milestone", value: (row) => row.milestone },
    ],
    clickup: [
        { heading: "Name", value: (row) => row.title },
        { heading: "Status", value: (row) => row.status },
        { heading: "Assignee", value: (row) => row.assignee },
        { heading: "Due week", value: (row) => row.dueWeek },
        { heading: "Milestone", value: (row) => row.milestone },
    ],
    asana: [
        { heading: "Name", value: (row) => row.title },
        { heading: "Status", value: (row) => row.status },
        { heading: "Assignee", value: (row) => row.assignee },
        { heading: "Due week", value: (row) => row.dueWeek },
        { heading: "Milestone", value: (row) => row.milestone },
    ],
};

/** One CSV field: quoted only when it has to be, with the quote doubled, as CSV requires. */
const field = (value: string): string =>
    /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;

/**
 * The project's backlog as a file (R4-08). A due week is a week number, not a date, so it is exported as one and the
 * tool's date column is not pretended: the headings say "Due week" in every shape.
 */
export const backlogExport = (input: {
    project: string;
    tasks: readonly TaskDoc[];
    milestones: readonly { _id: { toString(): string }; number: number; scope: string }[];
    format: ExportFormat;
    shape: ExportShape;
}): { filename: string; contentType: string; content: string } => {
    const milestoneName = new Map(
        input.milestones.map((m) => [m._id.toString(), `${m.number}. ${m.scope}`]),
    );
    const rows: ExportRow[] = input.tasks.map((task) => ({
        title: task.title,
        status: task.status,
        assignee: task.assignee ?? "",
        dueWeek: task.dueWeek === null ? "" : String(task.dueWeek),
        milestone: task.milestoneId ? (milestoneName.get(task.milestoneId.toString()) ?? "") : "",
    }));
    const slug = input.project
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 40);
    const base = `${slug || "project"}-backlog`;
    if (input.format === "json") {
        return {
            filename: `${base}.json`,
            contentType: "application/json",
            content: JSON.stringify(
                {
                    project: input.project,
                    tasks: input.tasks.map((task, index) => ({
                        ...rows[index],
                        kind: task.kind,
                        doneAt: task.doneAt?.toISOString() ?? null,
                    })),
                },
                null,
                2,
            ),
        };
    }
    const layout = shapes[input.shape];
    const lines = [
        layout.map((column) => field(column.heading)).join(","),
        ...rows.map((row) => layout.map((column) => field(column.value(row))).join(",")),
    ];
    return {
        filename: `${base}-${input.shape}.csv`,
        contentType: "text/csv",
        content: `${lines.join("\r\n")}\r\n`,
    };
};
