import { Schema, model, type Types } from "mongoose";

/**
 * The AI cost limits (N-AI-02): one row, compare-and-set on `version`. A budget of 0 means AI is off, so an
 * unset row is the safe state — nothing spends tokens until an admin chooses a budget.
 */
export interface AiSettingsDoc {
    readonly _id: Types.ObjectId;
    readonly singleton: "settings";
    readonly dailyTokenBudget: number;
    readonly perCallTokenCap: number;
    readonly version: number;
    readonly updatedBy: Types.ObjectId;
    readonly updatedAt: Date;
}

const schema = new Schema<AiSettingsDoc>(
    {
        singleton: { type: String, required: true, unique: true, enum: ["settings"] },
        dailyTokenBudget: { type: Number, required: true, min: 0 },
        perCallTokenCap: { type: Number, required: true, min: 1 },
        version: { type: Number, required: true, min: 1 },
        updatedBy: { type: Schema.Types.ObjectId, ref: "StaffUser", required: true },
        updatedAt: { type: Date, required: true },
    },
    { collection: "ai_settings", versionKey: false, timestamps: false },
);

export const AiSettingsModel = model<AiSettingsDoc>("AiSettings", schema);
