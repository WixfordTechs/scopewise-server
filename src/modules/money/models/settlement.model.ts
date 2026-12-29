import { Schema, model, type Types } from "mongoose";
import { settlement_statuses, type SettlementStatus } from "@modules/money/money.constants.js";

/**
 * A settlement record: what one agency was owed for one period, computed from the ledger and the released
 * milestone funds, and the payouts that left the balance in that window.
 *
 * It is a record of an internal calculation — not a partner statement and not a bank transfer. `settlementKey`
 * is `settle:<agencyId>:<periodStart>:<periodEnd>` and is unique, so running the calculation twice returns the
 * same record instead of a duplicate. `providerRef` is the reconciliation reference a partner statement would
 * carry once a real partner exists; today it is the deterministic simulated reference.
 */
export interface SettlementDoc {
    readonly _id: Types.ObjectId;
    settlementKey: string;
    agencyId: Types.ObjectId;
    periodStart: Date;
    periodEnd: Date;
    /** Agency share of released milestone funds before the transaction fee. */
    releasedGrossMinor: number;
    /** Fees withheld from those releases. */
    feeMinor: number;
    /** Agency share actually credited to `agency_owed` (gross − fee). */
    netReleasedMinor: number;
    /** Payouts that left `agency_owed` inside the window. */
    paidOutMinor: number;
    /** `agency_owed` balance for the agency at the end of the window. */
    closingBalanceMinor: number;
    status: SettlementStatus;
    /** Deterministic reconciliation reference; always prefixed with the simulation label. */
    providerRef: string;
    /** True while no partner settlement feed exists: the record is a simulated reconciliation reference. */
    simulated: boolean;
    simulation: string | null;
    ledgerIntegrityOk: boolean;
    createdBy: Types.ObjectId | null;
    confirmedBy: Types.ObjectId | null;
    confirmedAt: Date | null;
    voidReason: string | null;
    createdAt: Date;
    updatedAt: Date;
}

const schema = new Schema<SettlementDoc>(
    {
        settlementKey: { type: String, required: true, unique: true, maxlength: 160 },
        agencyId: { type: Schema.Types.ObjectId, required: true, index: true },
        periodStart: { type: Date, required: true },
        periodEnd: { type: Date, required: true },
        releasedGrossMinor: { type: Number, required: true, default: 0 },
        feeMinor: { type: Number, required: true, default: 0 },
        netReleasedMinor: { type: Number, required: true, default: 0 },
        paidOutMinor: { type: Number, required: true, default: 0 },
        closingBalanceMinor: { type: Number, required: true, default: 0 },
        status: { type: String, enum: settlement_statuses, default: "draft" },
        providerRef: { type: String, required: true, maxlength: 160 },
        simulated: { type: Boolean, default: true },
        simulation: { type: String, default: null, maxlength: 40 },
        ledgerIntegrityOk: { type: Boolean, required: true, default: true },
        createdBy: { type: Schema.Types.ObjectId, default: null },
        confirmedBy: { type: Schema.Types.ObjectId, default: null },
        confirmedAt: { type: Date, default: null },
        voidReason: { type: String, default: null, maxlength: 300 },
    },
    {
        collection: "money_settlements",
        timestamps: { createdAt: true, updatedAt: true },
        versionKey: false,
    },
);
schema.index({ periodEnd: -1, createdAt: -1 });
schema.index({ status: 1, periodEnd: -1 });

export const SettlementModel = model<SettlementDoc>("MoneySettlement", schema);
