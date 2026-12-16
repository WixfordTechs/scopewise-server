import { Schema, model, type Types } from "mongoose";
import { ai_tasks, type AiTask } from "@modules/ai/ai.constants.js";

/** One immutable prompt/model configuration (N-AI-02). A proposal is a new row; nothing edits a row. */
export interface AiConfigVersionDoc {
    readonly _id: Types.ObjectId;
    readonly version: number;
    readonly prompt: string;
    readonly primary: string;
    readonly fallback: string;
    readonly routing: readonly { readonly task: AiTask; readonly model: string }[];
    readonly checksum: string;
    readonly createdBy: Types.ObjectId;
    readonly createdAt: Date;
}

const schema = new Schema<AiConfigVersionDoc>(
    {
        version: { type: Number, required: true, unique: true, min: 1 },
        prompt: { type: String, required: true },
        primary: { type: String, required: true },
        fallback: { type: String, required: true },
        routing: {
            type: [
                new Schema(
                    {
                        task: { type: String, enum: ai_tasks, required: true },
                        model: { type: String, required: true },
                    },
                    { _id: false },
                ),
            ],
            required: true,
        },
        checksum: { type: String, required: true },
        createdBy: { type: Schema.Types.ObjectId, ref: "StaffUser", required: true },
        createdAt: { type: Date, required: true },
    },
    { collection: "ai_config_versions", versionKey: false, timestamps: false },
);

export const AiConfigVersionModel = model<AiConfigVersionDoc>("AiConfigVersion", schema);
