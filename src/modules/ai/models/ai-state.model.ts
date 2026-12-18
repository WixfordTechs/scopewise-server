import { Schema, model } from "mongoose";

/**
 * Which immutable configuration is live and which is awaiting a decision (N-AI-02).
 *
 * Configurations never change; this single row only points at them, so "make live" is one atomic update and the
 * history of what was live is the audit trail plus the unchanged config rows.
 */
export interface AiStateDoc {
    readonly singleton: "state";
    readonly liveConfigVersion: number | null;
    readonly pendingConfigVersion: number | null;
    readonly version: number;
}

const schema = new Schema<AiStateDoc>(
    {
        singleton: { type: String, required: true, unique: true, enum: ["state"] },
        liveConfigVersion: { type: Number, default: null },
        pendingConfigVersion: { type: Number, default: null },
        version: { type: Number, required: true, min: 1 },
    },
    { collection: "ai_state", versionKey: false, timestamps: false },
);

export const AiStateModel = model<AiStateDoc>("AiState", schema);
