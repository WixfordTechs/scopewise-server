import { Schema, model } from "mongoose";

/**
 * Gap-free invoice/credit-note sequence counters (V4/V5). The increment runs inside the caller's MongoDB
 * transaction, so an aborted issue rolls the counter back and a committed issue never skips a number.
 */
export interface InvoiceSequenceDoc {
    readonly _id: string;
    seq: number;
}

const schema = new Schema<InvoiceSequenceDoc>(
    {
        _id: { type: String, required: true },
        seq: { type: Number, required: true, min: 0, default: 0 },
    },
    { collection: "money_invoice_sequences", versionKey: false, timestamps: false },
);

export const InvoiceSequenceModel = model<InvoiceSequenceDoc>("MoneyInvoiceSequence", schema);
