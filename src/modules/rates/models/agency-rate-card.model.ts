import { Schema, model, type Types } from "mongoose";
import { rate_card_roles, type RateCardRole } from "@modules/rates/rate-card.constants.js";

/**
 * One version of an **agency's own** rate card (N-RATE-02, approved 2026-12-16, option A).
 *
 * Owned by the agency, versioned, in BDT, five roles — visible to the agency and to staff only, never public.
 * Unlike the platform card there is no draft/publish step: the agency saves, and each save is the next
 * immutable version (`{agencyUserId, version}` is unique), so a bid that cites version 4 can always be explained.
 * A role the agency does not offer is stored as 0.
 */
export interface AgencyRateCardDoc {
    readonly _id: Types.ObjectId;
    readonly agencyUserId: Types.ObjectId;
    readonly version: number;
    readonly currency: string;
    readonly rates: Readonly<Record<RateCardRole, number>>;
    readonly checksum: string;
    readonly createdBy: Types.ObjectId;
    readonly createdAt: Date;
}

const ratesSchema = Object.fromEntries(
    rate_card_roles.map((role) => [role, { type: Number, required: true, min: 0 }]),
);

const schema = new Schema<AgencyRateCardDoc>(
    {
        agencyUserId: { type: Schema.Types.ObjectId, ref: "User", required: true },
        version: { type: Number, required: true, min: 1 },
        currency: { type: String, required: true },
        rates: { type: new Schema({ ...ratesSchema }, { _id: false }), required: true },
        checksum: { type: String, required: true },
        createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
        createdAt: { type: Date, required: true },
    },
    { collection: "agency_rate_cards", versionKey: false, timestamps: false },
);

schema.index({ agencyUserId: 1, version: 1 }, { unique: true });

export const AgencyRateCardModel = model<AgencyRateCardDoc>("AgencyRateCard", schema);
