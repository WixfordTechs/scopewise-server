import { Schema, model, type Types } from "mongoose";
import { verification_note_length } from "@modules/verification/verification.constants.js";

/**
 * A staff note on a vetting application (M8-T05, contract §3).
 *
 * Notes are a separate collection rather than an array on the application for two reasons: the
 * application document stays small on the queue's hottest read, and a note is append-only — nothing here is
 * ever edited or deleted, so the conversation about a decision survives it.
 */
export interface VerificationNoteDoc {
    readonly _id: Types.ObjectId;
    readonly applicationId: Types.ObjectId;
    /** The agency the note is about, so listing by account needs no join. */
    readonly agencyUserId: Types.ObjectId;
    readonly authorId: Types.ObjectId;
    readonly text: string;
    readonly createdAt: Date;
}

const noteSchema = new Schema<VerificationNoteDoc>(
    {
        applicationId: {
            type: Schema.Types.ObjectId,
            ref: "VerificationApplication",
            required: true,
        },
        agencyUserId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        authorId: { type: Schema.Types.ObjectId, ref: "StaffUser", required: true },
        text: { type: String, required: true, trim: true, maxlength: verification_note_length },
        createdAt: { type: Date, required: true, default: () => new Date() },
    },
    { collection: "verification_notes", versionKey: false, timestamps: false },
);

noteSchema.index({ applicationId: 1, createdAt: -1 });

export const VerificationNoteModel = model<VerificationNoteDoc>("VerificationNote", noteSchema);
