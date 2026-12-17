import { z } from "zod";
import {
    change_statuses,
    decision_kinds,
    dispute_statuses,
    parties,
    split_max,
    split_min,
    task_kinds,
    task_statuses,
} from "@modules/delivery/delivery.constants.js";
import { export_formats, export_shapes } from "@modules/delivery/services/backlog-export.js";

const iso = z.iso.datetime();

export const noteSchema = z
    .object({ text: z.string().trim().min(3, "Write at least 3 characters.").max(1000) })
    .strict();
export const askSchema = z
    .object({
        who: z.enum(parties),
        question: z.string().trim().min(10, "Ask in at least 10 characters.").max(500),
    })
    .strict();
export const decideSchema = z
    .object({
        kind: z.enum(decision_kinds),
        agencyPercent: z.number().int().min(0).max(100).default(0),
        reason: z.string().trim().min(20, "Write a reason of at least 20 characters.").max(2000),
    })
    .strict()
    .refine(
        (v) => v.kind !== "split" || (v.agencyPercent >= split_min && v.agencyPercent <= split_max),
        {
            message: `A split gives the agency between ${split_min} and ${split_max} percent.`,
            path: ["agencyPercent"],
        },
    );
export const reviewHideSchema = z
    .object({
        reason: z.string().trim().min(5, "Give a reason of at least 5 characters.").max(500),
    })
    .strict();

/** A backlog task (R4-04): the agency's own line of work, with the week it is expected and who does it. */
export const addTaskSchema = z
    .object({
        title: z.string().trim().min(3, "Give the task a title of at least 3 characters.").max(200),
        assignee: z.enum(parties).nullable().default(null),
        dueWeek: z.number().int().min(1).max(260).nullable().default(null),
        milestoneId: z.string().trim().min(1).max(64).nullable().default(null),
    })
    .strict();
export const updateTaskSchema = z
    .object({
        title: z.string().trim().min(3).max(200).optional(),
        assignee: z.enum(parties).nullable().optional(),
        dueWeek: z.number().int().min(1).max(260).nullable().optional(),
        status: z.enum(task_statuses).optional(),
    })
    .strict()
    .refine((value) => Object.keys(value).length > 0, { message: "Nothing to change." });

/** A file already uploaded against the project, moved onto the dispute (R5-04). */
export const disputeEvidenceSchema = z
    .object({ fileId: z.string().trim().min(1).max(64) })
    .strict();

export const exportQuerySchema = z
    .object({
        format: z.enum(export_formats).default("csv"),
        shape: z.enum(export_shapes).default("plain"),
    })
    .strict();

export const backlogFileSchema = z
    .object({
        filename: z.string(),
        contentType: z.string(),
        /** The file itself, so the web can save it without a second request. */
        content: z.string(),
    })
    .strict();

export const taskListSchema = z
    .object({
        tasks: z.array(
            z
                .object({
                    id: z.string(),
                    title: z.string(),
                    status: z.enum(task_statuses),
                    assignee: z.enum(parties).nullable(),
                    dueWeek: z.number().int().nullable(),
                    kind: z.enum(task_kinds),
                    milestoneId: z.string().nullable(),
                    doneAt: iso.nullable(),
                })
                .strict(),
        ),
        /** Milestones and dated tasks together, earliest week first: the schedule the two sides work to. */
        schedule: z.array(
            z
                .object({
                    kind: z.enum(["milestone", "task"]),
                    id: z.string(),
                    label: z.string(),
                    state: z.string(),
                    dueWeek: z.number().int().nullable(),
                })
                .strict(),
        ),
    })
    .strict();

export type DecideInput = z.infer<typeof decideSchema>;

export const changeRequestsSnapshotSchema = z
    .object({
        /** Pass as `cursor` to read older requests; null when this is the last page. */
        next: z.string().nullable(),
        requests: z.array(
            z
                .object({
                    id: z.string(),
                    projectId: z.string(),
                    project: z.string(),
                    client: z.string(),
                    agency: z.string(),
                    scopeVersion: z.number().int(),
                    request: z.string(),
                    raisedBy: z.enum(parties),
                    costMinor: z.number().int(),
                    weeks: z.number(),
                    mvp: z.string(),
                    status: z.enum(change_statuses),
                    raisedAt: iso,
                    decidedAt: iso.nullable(),
                    projectValueMinor: z.number().int(),
                    notes: z.array(
                        z.object({ text: z.string(), by: z.string(), at: iso }).strict(),
                    ),
                })
                .strict(),
        ),
    })
    .strict();

export const disputesSnapshotSchema = z
    .object({
        /** Pass as `cursor` to read older disputes; null when this is the last page. */
        next: z.string().nullable(),
        disputes: z.array(
            z
                .object({
                    id: z.string(),
                    fundId: z.string().nullable(),
                    project: z.string(),
                    milestone: z.number().int(),
                    scope: z.string(),
                    client: z.string(),
                    agency: z.string(),
                    amountMinor: z.number().int(),
                    via: z.string().nullable(),
                    fundedAt: iso.nullable(),
                    submittedAt: iso.nullable(),
                    openedAt: iso,
                    openedBy: z.enum(parties),
                    status: z.enum(dispute_statuses),
                    title: z.string(),
                    clientStatement: z.string(),
                    agencyStatement: z.string(),
                    lockedScope: z.string(),
                    evidence: z.array(
                        z.object({ party: z.enum(parties), file: z.string() }).strict(),
                    ),
                    ask: z
                        .object({ who: z.enum(parties), text: z.string(), at: iso, by: z.string() })
                        .strict()
                        .nullable(),
                    outcome: z
                        .object({
                            kind: z.enum(decision_kinds),
                            agencyPercent: z.number().int(),
                            by: z.string(),
                            at: iso,
                            reason: z.string(),
                        })
                        .strict()
                        .nullable(),
                })
                .strict(),
        ),
    })
    .strict();

/** Older staff lists: pass the `next` cursor from the previous page. */
export const staffCursorQuerySchema = z
    .object({ cursor: z.string().trim().min(1).max(512).optional() })
    .strict();
