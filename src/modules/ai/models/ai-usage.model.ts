import { Schema, model } from "mongoose";
import { ai_tasks, type AiTask } from "@modules/ai/ai.constants.js";

/**
 * One metered AI call. Tokens and counts only: money is not recorded until a provider and its price list are
 * chosen (M9-T08), because the approved currency registry (X-FIN-04) has no unit for a provider's dollar price.
 * No brief text and nothing about the customer is stored here.
 */
export interface AiUsageDoc {
    readonly task: AiTask;
    readonly configVersion: number | null;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly ok: boolean;
    readonly at: Date;
}

const schema = new Schema<AiUsageDoc>(
    {
        task: { type: String, enum: ai_tasks, required: true },
        configVersion: { type: Number, default: null },
        promptTokens: { type: Number, required: true, min: 0 },
        completionTokens: { type: Number, required: true, min: 0 },
        ok: { type: Boolean, required: true },
        at: { type: Date, required: true, index: true },
    },
    { collection: "ai_usage", versionKey: false, timestamps: false },
);

export const AiUsageModel = model<AiUsageDoc>("AiUsage", schema);
