import { Schema, model, type Types } from "mongoose";
import { consultation_channels } from "@modules/crm/crm.constants.js";

/** One booked consultation (C-10). It is linked to a client lead and never moves the lead's stage by itself. */
export interface ConsultationDoc {
    readonly _id: Types.ObjectId;
    leadId: Types.ObjectId;
    startsAt: Date;
    channel: (typeof consultation_channels)[number];
    ownerId: Types.ObjectId;
    status: "scheduled" | "done";
    questions: string[];
    answered: number[];
    outcomeNote: string | null;
    bookedBy: Types.ObjectId;
    completedAt: Date | null;
    createdAt: Date;
}

const schema = new Schema<ConsultationDoc>(
    {
        leadId: { type: Schema.Types.ObjectId, ref: "CrmLead", required: true },
        startsAt: { type: Date, required: true },
        channel: { type: String, enum: consultation_channels, required: true },
        ownerId: { type: Schema.Types.ObjectId, required: true },
        status: { type: String, enum: ["scheduled", "done"], default: "scheduled" },
        questions: { type: [String], default: [] },
        answered: { type: [Number], default: [] },
        outcomeNote: { type: String, default: null },
        bookedBy: { type: Schema.Types.ObjectId, required: true },
        completedAt: { type: Date, default: null },
        createdAt: { type: Date, required: true },
    },
    { collection: "consultations", versionKey: false, timestamps: false },
);
schema.index({ startsAt: 1 });
schema.index({ leadId: 1 });

export const ConsultationModel = model<ConsultationDoc>("Consultation", schema);
