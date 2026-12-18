import { z } from "zod";
import {
    consultation_channels,
    consultation_questions_max,
    crm_kinds,
    crm_limits,
    lost_reasons,
    message_channels,
    task_due_hours,
} from "@modules/crm/crm.constants.js";

const text = z.string().trim().min(crm_limits.text.min).max(crm_limits.text.max);
const objectId = z.string().regex(/^[a-f0-9]{24}$/i, "Not a valid id.");

export const createLeadSchema = z
    .object({
        kind: z.enum(crm_kinds),
        name: z.string().trim().min(crm_limits.name.min).max(crm_limits.name.max).optional(),
        company: z.string().trim().max(crm_limits.company.max).optional(),
        email: z.email().max(254).optional(),
        project: z.string().trim().max(crm_limits.project.max).optional(),
    })
    .strict();

export const stageSchema = z.object({ stage: z.string().trim().min(1).max(60) }).strict();
export const ownerSchema = z.object({ ownerId: objectId.nullable() }).strict();
export const messageSchema = z.object({ channel: z.enum(message_channels), text }).strict();
export const taskSchema = z
    .object({
        text: z.string().trim().min(1).max(300),
        dueHours: z.union([z.literal(4), z.literal(24), z.literal(72)]),
    })
    .strict();
export const taskDoneSchema = z.object({ done: z.boolean() }).strict();
export const noteSchema = z.object({ note: z.string().max(crm_limits.note.max) }).strict();
export const outcomeSchema = z
    .object({
        outcome: z.enum(["won", "lost", "reopen"]),
        lostReason: z.enum(lost_reasons).optional(),
        lostNote: z.string().trim().max(500).optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
        if (value.outcome === "lost" && !value.lostReason) {
            ctx.addIssue({ code: "custom", path: ["lostReason"], message: "Pick a lost reason." });
        }
    });
export const reminderSchema = messageSchema;

export const bookConsultationSchema = z
    .object({
        leadId: objectId,
        startsAt: z.iso.datetime(),
        channel: z.enum(consultation_channels),
        ownerId: objectId,
        questions: z
            .array(z.string().trim().min(1).max(300))
            .max(consultation_questions_max)
            .default([]),
    })
    .strict();
export const reassignConsultationSchema = z.object({ ownerId: objectId }).strict();
export const consultationOutcomeSchema = z
    .object({
        answered: z.array(z.number().int().min(0).max(consultation_questions_max)),
        note: z.string().trim().max(2000).default(""),
    })
    .strict();

/* ----------------------------- responses ----------------------------- */

const iso = z.iso.datetime();
const timeline = z.array(
    z
        .object({
            id: z.string(),
            tone: z.enum(["g", "b", "a"]),
            title: z.string(),
            detail: z.string(),
            at: iso,
        })
        .strict(),
);
const tasks = z.array(
    z
        .object({
            id: z.string(),
            text: z.string(),
            dueAt: iso,
            done: z.boolean(),
            createdById: z.string(),
        })
        .strict(),
);

export const leadSummarySchema = z
    .object({
        id: z.string(),
        kind: z.enum(crm_kinds),
        name: z.string(),
        company: z.string(),
        stage: z.string(),
        source: z.string(),
        ownerId: z.string().nullable(),
        valueMinor: z.number().int(),
        currency: z.string(),
        project: z.string(),
        outcome: z.enum(["open", "won", "lost"]),
        lostReason: z.string().nullable(),
        lostNote: z.string().nullable(),
        lastActivityAt: iso,
        slaAt: iso.nullable(),
        dropoff: z.string().nullable(),
        estimateAt: iso.nullable(),
        reminder: z.object({ channel: z.string(), at: iso }).strict().nullable(),
        notes: z.string(),
        tasks,
        timeline,
        /** How many messages exist; the bodies are only in the drawer (N-ADM-04). */
        messageCount: z.number().int(),
        hasEstimateLink: z.boolean(),
    })
    .strict();

export const leadDetailSchema = leadSummarySchema
    .extend({
        messages: z.array(
            z
                .object({
                    id: z.string(),
                    channel: z.enum(message_channels),
                    direction: z.enum(["out", "in"]),
                    text: z.string(),
                    at: iso,
                })
                .strict(),
        ),
    })
    .strict();

export const crmSnapshotSchema = z
    .object({
        leads: z.array(leadSummarySchema),
        staff: z.array(
            z.object({ id: z.string(), name: z.string(), analyst: z.boolean() }).strict(),
        ),
        rules: z
            .object({
                leadSlaHours: z.number().int(),
                estimateValidDays: z.number().int(),
                expiryWindowDays: z.number().int(),
                forecastProbabilities: z.record(z.string(), z.number()),
            })
            .strict(),
        viewerId: z.string(),
    })
    .strict();

export const consultationSchema = z
    .object({
        id: z.string(),
        leadId: z.string(),
        startsAt: iso,
        channel: z.enum(consultation_channels),
        ownerId: z.string(),
        status: z.enum(["scheduled", "done"]),
        questions: z.array(z.string()),
        answered: z.array(z.number().int()),
        outcomeNote: z.string().nullable(),
        project: z.string(),
        client: z.string(),
        company: z.string(),
    })
    .strict();

export const consultationsSnapshotSchema = z
    .object({
        consultations: z.array(consultationSchema),
        analysts: z.array(z.object({ id: z.string(), name: z.string() }).strict()),
        clients: z.array(
            z
                .object({
                    id: z.string(),
                    name: z.string(),
                    company: z.string(),
                    project: z.string(),
                })
                .strict(),
        ),
        rules: z.object({ priceFrom: z.number().int() }).strict(),
    })
    .strict();

export type CreateLeadInput = z.infer<typeof createLeadSchema>;
export type OutcomeInput = z.infer<typeof outcomeSchema>;
export type BookConsultationInput = z.infer<typeof bookConsultationSchema>;
export type ConsultationOutcomeInput = z.infer<typeof consultationOutcomeSchema>;
export const due_hours_allowed = task_due_hours;

/** Quick Estimate capture from the web (M9-T16). The visitor agrees to the wording whose version they were shown. */
/** R7-04: a customer's own consultations, as the web may show them (no internal outcome notes). */
export const customerConsultationSchema = z
    .object({
        id: z.string(),
        startsAt: iso,
        channel: z.enum(consultation_channels),
        status: z.enum(["scheduled", "done"]),
        questions: z.array(z.string()),
        answered: z.array(z.number().int()),
        ownerName: z.string(),
        project: z.string(),
    })
    .strict();

export const customerConsultationsSchema = z
    .object({
        consultations: z.array(customerConsultationSchema),
        requested: z.boolean(),
    })
    .strict();

export const consultationRequestResultSchema = z
    .object({ requested: z.boolean(), already: z.boolean() })
    .strict();

/** The public web asks for a consultation for an email that already left a lead (Quick Estimate). */
export const publicConsultationRequestSchema = z.object({ email: z.email().max(254) }).strict();
export type PublicConsultationRequestInput = z.infer<typeof publicConsultationRequestSchema>;

export const captureLeadSchema = z
    .object({
        name: z.string().trim().min(crm_limits.name.min).max(crm_limits.name.max),
        email: z.email().max(254),
        company: z.string().trim().max(crm_limits.company.max).optional(),
        project: z.string().trim().max(crm_limits.project.max).optional(),
        consentVersion: z.number().int().min(1),
    })
    .strict();
export type CaptureLeadInput = z.infer<typeof captureLeadSchema>;
