import { Schema, model, type Types } from "mongoose";

/** A partner statement balance Finance records by hand (F-11), because no partner API exists. */
export interface StatementDoc {
    readonly _id: Types.ObjectId;
    balanceMinor: number;
    asOf: Date;
    note: string;
    recordedBy: Types.ObjectId;
    createdAt: Date;
}
const statementSchema = new Schema<StatementDoc>(
    {
        balanceMinor: { type: Number, required: true, min: 0, validate: Number.isInteger },
        asOf: { type: Date, required: true },
        note: { type: String, default: "", maxlength: 300 },
        recordedBy: { type: Schema.Types.ObjectId, required: true },
    },
    {
        collection: "money_statements",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
statementSchema.index({ asOf: -1, createdAt: -1 });
export const StatementModel = model<StatementDoc>("MoneyStatement", statementSchema);

/** One daily comparison. A mismatch stays `open` until resolved by hand with a note (N-FIN-04). */
export interface ReconciliationRunDoc {
    readonly _id: Types.ObjectId;
    day: string;
    status: "no_statement" | "ok" | "discrepancy";
    expectedMinor: number;
    statementMinor: number | null;
    differenceMinor: number | null;
    integrityOk: boolean;
    resolution: { note: string; byId: Types.ObjectId; at: Date } | null;
    createdAt: Date;
}
const runSchema = new Schema<ReconciliationRunDoc>(
    {
        day: { type: String, required: true, unique: true },
        status: { type: String, enum: ["no_statement", "ok", "discrepancy"], required: true },
        expectedMinor: { type: Number, required: true },
        statementMinor: { type: Number, default: null },
        differenceMinor: { type: Number, default: null },
        integrityOk: { type: Boolean, required: true },
        resolution: {
            type: new Schema(
                {
                    note: { type: String, required: true, maxlength: 500 },
                    byId: { type: Schema.Types.ObjectId, required: true },
                    at: { type: Date, required: true },
                },
                { _id: false },
            ),
            default: null,
        },
    },
    {
        collection: "money_reconciliation_runs",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
export const ReconciliationRunModel = model<ReconciliationRunDoc>(
    "MoneyReconciliationRun",
    runSchema,
);
