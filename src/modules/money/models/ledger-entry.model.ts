import { Schema, model, type Types } from "mongoose";
import {
    ledger_accounts,
    revenue_streams,
    type LedgerAccount,
} from "@modules/money/money.constants.js";

/**
 * One line of the append-only double-entry ledger (F-02). Lines of a posting share `txKey` and always balance.
 * They are never updated or deleted; a correction is a new reversing posting.
 */
export interface LedgerEntryDoc {
    readonly _id: Types.ObjectId;
    txKey: string;
    line: number;
    account: LedgerAccount;
    direction: "debit" | "credit";
    amountMinor: number;
    currency: "BDT";
    refType: string;
    refId: Types.ObjectId;
    /** The agency or client the line belongs to, for per-party balances. */
    partyId: Types.ObjectId | null;
    stream: (typeof revenue_streams)[number] | null;
    feeVersion: number | null;
    memo: string;
    reversal: boolean;
    postedAt: Date;
}

const schema = new Schema<LedgerEntryDoc>(
    {
        txKey: { type: String, required: true, maxlength: 160 },
        line: { type: Number, required: true, min: 0 },
        account: { type: String, enum: ledger_accounts, required: true },
        direction: { type: String, enum: ["debit", "credit"], required: true },
        amountMinor: { type: Number, required: true, min: 1, validate: Number.isInteger },
        currency: { type: String, enum: ["BDT"], default: "BDT" },
        refType: { type: String, required: true, maxlength: 40 },
        refId: { type: Schema.Types.ObjectId, required: true },
        partyId: { type: Schema.Types.ObjectId, default: null },
        stream: { type: String, enum: [...revenue_streams, null], default: null },
        feeVersion: { type: Number, default: null },
        memo: { type: String, default: "", maxlength: 200 },
        reversal: { type: Boolean, default: false },
        postedAt: { type: Date, default: () => new Date() },
    },
    { collection: "money_ledger_entries", versionKey: false },
);
schema.index({ txKey: 1, line: 1 }, { unique: true });
schema.index({ account: 1, postedAt: 1 });
schema.index({ partyId: 1, account: 1 });
schema.index({ refType: 1, refId: 1 });

// Append-only: the model refuses every mutation path other than create.
const refuse = (): never => {
    throw new Error("The ledger is append-only.");
};
for (const hook of [
    "updateOne",
    "updateMany",
    "findOneAndUpdate",
    "findOneAndReplace",
    "replaceOne",
    "deleteOne",
    "deleteMany",
    "findOneAndDelete",
] as const) {
    schema.pre(hook, refuse);
}
schema.pre("bulkWrite", () => {
    refuse();
});
schema.pre("save", function () {
    if (!this.isNew) refuse();
});

export const LedgerEntryModel = model<LedgerEntryDoc>("MoneyLedgerEntry", schema);
