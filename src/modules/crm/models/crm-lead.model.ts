import { Schema, model, type Types } from "mongoose";
import { crm_kinds, message_channels, lost_reasons } from "@modules/crm/crm.constants.js";

/**
 * One CRM lead (M9-T18). Tasks, messages and the timeline are embedded and bounded: a lead is read as a whole in
 * its drawer, and the cap keeps the document small. Messages are a **log** (N-ADM-05 C-06): nothing is sent.
 *
 * "One open lead per (kind, email)" is a partial unique index, so two simultaneous captures cannot both create it.
 */
export interface LeadTask {
    readonly _id: Types.ObjectId;
    text: string;
    dueAt: Date;
    done: boolean;
    createdBy: Types.ObjectId;
}
export interface LeadMessage {
    readonly _id: Types.ObjectId;
    channel: (typeof message_channels)[number];
    direction: "out" | "in";
    text: string;
    at: Date;
}
export interface LeadEvent {
    readonly _id: Types.ObjectId;
    tone: "g" | "b" | "a";
    title: string;
    detail: string;
    at: Date;
}

export interface CrmLeadDoc {
    readonly _id: Types.ObjectId;
    kind: (typeof crm_kinds)[number];
    name: string;
    company: string;
    email: string | null;
    source: string;
    stage: string;
    ownerId: Types.ObjectId | null;
    valueMinor: number;
    currency: string;
    project: string;
    open: boolean;
    outcome: "open" | "won" | "lost";
    lostReason: string | null;
    lostNote: string | null;
    notes: string;
    slaAt: Date | null;
    slaMetAt: Date | null;
    dropoff: string | null;
    estimateAt: Date | null;
    /** The customer's brief behind the estimate, when the lead came from Quick Estimate. */
    briefRef: { userId: Types.ObjectId; briefId: Types.ObjectId } | null;
    /** R7-04: when the customer asked for a consultation (from the web); null until then. */
    consultationRequestedAt: Date | null;
    reminder: { channel: string; at: Date } | null;
    consentVersion: string | null;
    lastActivityAt: Date;
    tasks: LeadTask[];
    messages: LeadMessage[];
    timeline: LeadEvent[];
    createdBy: Types.ObjectId | null;
    createdAt: Date;
}

const task = new Schema<LeadTask>(
    {
        text: { type: String, required: true },
        dueAt: { type: Date, required: true },
        done: { type: Boolean, default: false },
        createdBy: { type: Schema.Types.ObjectId, required: true },
    },
    { versionKey: false },
);
const message = new Schema<LeadMessage>(
    {
        channel: { type: String, enum: message_channels, required: true },
        direction: { type: String, enum: ["out", "in"], required: true },
        text: { type: String, required: true },
        at: { type: Date, required: true },
    },
    { versionKey: false },
);
const event = new Schema<LeadEvent>(
    {
        tone: { type: String, enum: ["g", "b", "a"], required: true },
        title: { type: String, required: true },
        detail: { type: String, default: "" },
        at: { type: Date, required: true },
    },
    { versionKey: false },
);

const schema = new Schema<CrmLeadDoc>(
    {
        kind: { type: String, enum: crm_kinds, required: true },
        name: { type: String, required: true },
        company: { type: String, default: "" },
        email: { type: String, default: null, lowercase: true, trim: true },
        source: { type: String, default: "Staff" },
        stage: { type: String, required: true },
        ownerId: { type: Schema.Types.ObjectId, default: null },
        valueMinor: { type: Number, default: 0, min: 0 },
        currency: { type: String, default: "BDT" },
        project: { type: String, default: "" },
        open: { type: Boolean, default: true },
        outcome: { type: String, enum: ["open", "won", "lost"], default: "open" },
        lostReason: { type: String, enum: [...lost_reasons, null], default: null },
        lostNote: { type: String, default: null },
        notes: { type: String, default: "" },
        slaAt: { type: Date, default: null },
        slaMetAt: { type: Date, default: null },
        dropoff: { type: String, default: null },
        estimateAt: { type: Date, default: null },
        briefRef: {
            type: new Schema(
                {
                    userId: { type: Schema.Types.ObjectId, required: true },
                    briefId: { type: Schema.Types.ObjectId, required: true },
                },
                { _id: false },
            ),
            default: null,
        },
        consultationRequestedAt: { type: Date, default: null },
        reminder: {
            type: new Schema({ channel: String, at: Date }, { _id: false }),
            default: null,
        },
        consentVersion: { type: String, default: null },
        lastActivityAt: { type: Date, required: true },
        tasks: { type: [task], default: [] },
        messages: { type: [message], default: [] },
        timeline: { type: [event], default: [] },
        createdBy: { type: Schema.Types.ObjectId, default: null },
        createdAt: { type: Date, required: true },
    },
    { collection: "crm_leads", versionKey: false, timestamps: false },
);

schema.index(
    { kind: 1, email: 1 },
    { unique: true, partialFilterExpression: { open: true, email: { $type: "string" } } },
);
schema.index({ lastActivityAt: -1 });

export const CrmLeadModel = model<CrmLeadDoc>("CrmLead", schema);
