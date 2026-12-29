import { Schema, model, type Types } from "mongoose";

/**
 * An issued invoice or credit note (M14-T13, N-FIN-05, N-FIN-07). Documents are immutable snapshots: the issuer,
 * BIN, VAT rate and amounts are copied at issue time so later config changes never rewrite a tax document.
 * V4: `INV-<project>-<n>` and V5 `CN-<project>-<n>` are each gap-free per project, reserved in the same
 * transaction that writes the ledger posting/counter. `sourceKey` makes re-issue idempotent.
 */
export interface InvoiceDoc {
    readonly _id: Types.ObjectId;
    number: string;
    kind: "invoice" | "credit_note";
    sourceKey: string;
    projectId: Types.ObjectId;
    fundId: Types.ObjectId | null;
    invoiceId: Types.ObjectId | null;
    milestoneNumber: number | null;
    billedTo: Types.ObjectId;
    billedToName: string;
    purpose: string;
    currency: "BDT";
    amountMinor: number;
    netMinor: number;
    vatMinor: number;
    vatRateBps: number;
    vatLabel: string;
    issuer: string;
    issuerBin: string;
    retentionYears: number;
    status: "paid" | "credited";
    issuedAt: Date;
}

const schema = new Schema<InvoiceDoc>(
    {
        number: { type: String, required: true, unique: true, maxlength: 80 },
        kind: { type: String, enum: ["invoice", "credit_note"], required: true },
        sourceKey: { type: String, required: true, unique: true, maxlength: 160 },
        projectId: { type: Schema.Types.ObjectId, required: true, index: true },
        fundId: { type: Schema.Types.ObjectId, default: null },
        invoiceId: { type: Schema.Types.ObjectId, default: null },
        milestoneNumber: { type: Number, default: null },
        billedTo: { type: Schema.Types.ObjectId, required: true, index: true },
        billedToName: { type: String, required: true, maxlength: 200 },
        purpose: { type: String, required: true, maxlength: 300 },
        currency: { type: String, enum: ["BDT"], default: "BDT", required: true },
        amountMinor: { type: Number, required: true, min: 1, validate: Number.isInteger },
        netMinor: { type: Number, required: true, min: 0, validate: Number.isInteger },
        vatMinor: { type: Number, required: true, min: 0, validate: Number.isInteger },
        vatRateBps: { type: Number, required: true, min: 0, validate: Number.isInteger },
        vatLabel: { type: String, required: true, maxlength: 80 },
        issuer: { type: String, required: true, maxlength: 200 },
        issuerBin: { type: String, required: true, maxlength: 80 },
        retentionYears: { type: Number, required: true, min: 1, validate: Number.isInteger },
        status: { type: String, enum: ["paid", "credited"], required: true },
        issuedAt: { type: Date, required: true },
    },
    {
        collection: "money_invoices",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);

schema.index({ projectId: 1, issuedAt: -1 });
schema.index({ issuedAt: -1 });

export const InvoiceModel = model<InvoiceDoc>("MoneyInvoice", schema);
