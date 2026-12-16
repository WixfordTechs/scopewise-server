import { Schema, model, type Types } from "mongoose";

/**
 * A recorded golden-set run (N-AI-03). Immutable: a run that scored 84.9 stays 84.9. `goldenChecksum` ties the
 * score to the exact set of cases it ran on, so a run made before the set changed cannot unlock make-live.
 */
export interface AiEvaluationDoc {
    readonly _id: Types.ObjectId;
    readonly seq: number;
    readonly configVersion: number;
    readonly goldenChecksum: string;
    readonly cases: number;
    readonly precision: number;
    readonly recall: number;
    readonly by: Types.ObjectId;
    readonly at: Date;
}

const schema = new Schema<AiEvaluationDoc>(
    {
        seq: { type: Number, required: true, unique: true, min: 1 },
        configVersion: { type: Number, required: true, index: true },
        goldenChecksum: { type: String, required: true },
        cases: { type: Number, required: true, min: 1 },
        precision: { type: Number, required: true, min: 0, max: 100 },
        recall: { type: Number, required: true, min: 0, max: 100 },
        by: { type: Schema.Types.ObjectId, ref: "StaffUser", required: true },
        at: { type: Date, required: true },
    },
    { collection: "ai_evaluations", versionKey: false, timestamps: false },
);

export const AiEvaluationModel = model<AiEvaluationDoc>("AiEvaluation", schema);
