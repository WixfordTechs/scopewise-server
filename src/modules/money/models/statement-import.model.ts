import { Schema, model, type Types } from "mongoose";
import { statement_row_states, type StatementRowState } from "@modules/money/money.constants.js";

/**
 * One provider statement import (a CSV in the provider-neutral contract) and one row per data line.
 *
 * The contract is defined in `statement-import.service.ts`: `provider_ref,order_id,amount_minor,currency,
 * status,occurred_at`. No real ShurjoPay statement format is claimed — the fixtures are synthetic and marked
 * as such. A re-import of the same file is safe: rows whose `rowKey` already exists are stored as `duplicate`
 * and never matched twice.
 */
export interface StatementImportDoc {
    readonly _id: Types.ObjectId;
    /** Hash of the normalised file body: the same file twice is recognised. */
    fileHash: string;
    fileName: string;
    provider: string;
    environment: "sandbox" | "live";
    /** True when the file is a synthetic Sandbox fixture, which is what development always imports. */
    synthetic: boolean;
    simulation: string | null;
    totalRows: number;
    rowCounts: Record<string, number>;
    matchedMinor: number;
    unmatchedMinor: number;
    mismatchMinor: number;
    /** Set when the whole file is rejected (bad header, no rows, wrong format). */
    rejected: boolean;
    rejectionReason: string | null;
    importedBy: Types.ObjectId | null;
    createdAt: Date;
}

const importSchema = new Schema<StatementImportDoc>(
    {
        fileHash: { type: String, required: true, maxlength: 80 },
        fileName: { type: String, required: true, maxlength: 200 },
        provider: { type: String, required: true, maxlength: 40 },
        environment: { type: String, enum: ["sandbox", "live"], default: "sandbox" },
        synthetic: { type: Boolean, default: false },
        simulation: { type: String, default: null, maxlength: 40 },
        totalRows: { type: Number, required: true, default: 0 },
        rowCounts: { type: Schema.Types.Mixed, default: {} },
        matchedMinor: { type: Number, required: true, default: 0 },
        unmatchedMinor: { type: Number, required: true, default: 0 },
        mismatchMinor: { type: Number, required: true, default: 0 },
        rejected: { type: Boolean, default: false },
        rejectionReason: { type: String, default: null, maxlength: 300 },
        importedBy: { type: Schema.Types.ObjectId, default: null },
    },
    {
        collection: "money_statement_imports",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
importSchema.index({ createdAt: -1 });
importSchema.index({ fileHash: 1 });

export const StatementImportModel = model<StatementImportDoc>("MoneyStatementImport", importSchema);

/** One row of an imported statement with its match result and its review state. */
export interface StatementRowDoc {
    readonly _id: Types.ObjectId;
    importId: Types.ObjectId;
    line: number;
    providerRef: string;
    orderId: string;
    amountMinor: number | null;
    currency: string;
    providerStatus: string;
    occurredAt: Date | null;
    /** Stable identity of the row across imports: provider + provider_ref. */
    rowKey: string;
    state: StatementRowState;
    reason: string | null;
    paymentIntentId: Types.ObjectId | null;
    review: { note: string; byId: Types.ObjectId; at: Date } | null;
    createdAt: Date;
}

const rowSchema = new Schema<StatementRowDoc>(
    {
        importId: { type: Schema.Types.ObjectId, required: true, index: true },
        line: { type: Number, required: true },
        providerRef: { type: String, required: true, maxlength: 160 },
        orderId: { type: String, default: "", maxlength: 120 },
        amountMinor: { type: Number, default: null },
        currency: { type: String, default: "", maxlength: 8 },
        providerStatus: { type: String, default: "", maxlength: 40 },
        occurredAt: { type: Date, default: null },
        rowKey: { type: String, required: true, maxlength: 200 },
        state: { type: String, enum: statement_row_states, required: true },
        reason: { type: String, default: null, maxlength: 200 },
        paymentIntentId: { type: Schema.Types.ObjectId, default: null },
        review: {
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
        collection: "money_statement_rows",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
rowSchema.index({ importId: 1, line: 1 });
rowSchema.index({ rowKey: 1 });
rowSchema.index({ state: 1, createdAt: -1 });

export const StatementRowModel = model<StatementRowDoc>("MoneyStatementRow", rowSchema);
