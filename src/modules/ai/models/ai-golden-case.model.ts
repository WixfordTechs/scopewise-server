import { Schema, model, type Types } from "mongoose";

/**
 * One golden-set case: a staff-written brief and the features the analysis must find.
 *
 * X-AI-02: customer briefs are never copied here, because the golden set is what prompts are tuned against and
 * no tuning on client data is allowed. Cases are archived, never deleted, so an old run stays explainable.
 */
export interface AiGoldenCaseDoc {
    readonly _id: Types.ObjectId;
    readonly number: number;
    readonly title: string;
    readonly language: "en" | "bn";
    readonly brief: string;
    readonly expectedFeatures: readonly string[];
    lastResult: "pass" | "fail" | null;
    archivedAt: Date | null;
    readonly createdBy: Types.ObjectId;
    readonly createdAt: Date;
}

const schema = new Schema<AiGoldenCaseDoc>(
    {
        number: { type: Number, required: true, unique: true, min: 1 },
        title: { type: String, required: true },
        language: { type: String, enum: ["en", "bn"], required: true },
        brief: { type: String, required: true },
        expectedFeatures: { type: [String], required: true },
        lastResult: { type: String, enum: ["pass", "fail", null], default: null },
        archivedAt: { type: Date, default: null },
        createdBy: { type: Schema.Types.ObjectId, ref: "StaffUser", required: true },
        createdAt: { type: Date, required: true },
    },
    { collection: "ai_golden_cases", versionKey: false, timestamps: false },
);

schema.index({ archivedAt: 1, number: -1 });

export const AiGoldenCaseModel = model<AiGoldenCaseDoc>("AiGoldenCase", schema);
