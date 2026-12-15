import { Schema, model, type Types } from "mongoose";
import {
    rate_card_amount_max,
    rate_card_currency,
    rate_card_pm_share_max_bps,
    rate_card_roles,
    type RateCardRole,
} from "@modules/rates/rate-card.constants.js";

/**
 * The single **draft** platform rate card (M9-T04).
 *
 * One document, not one row per role: the card is published as a whole, so a half-saved card would be a price
 * list with a missing line. The row is created on the first write and never seeded — X-FIN-04 forbids shipping
 * the prototype's `HOURLY_RATE = 35` as if it were an agreed rate.
 *
 * Amounts are integer minor units in the approved launch currency; `pmShareBps` is stored as basis points and
 * **not** computed until the owner answers N-RATE-01 (X-FIN-04 defers percentage rounding).
 */
export interface RateCardDraftDoc {
    readonly _id: Types.ObjectId;
    readonly singleton: "draft";
    currency: string;
    pmShareBps: number;
    rates: Record<RateCardRole, number>;
    version: number;
    updatedBy?: Types.ObjectId;
    updatedAt: Date;
}

const ratesSchema = Object.fromEntries(
    rate_card_roles.map((role) => [
        role,
        { type: Number, required: true, min: 0, max: rate_card_amount_max },
    ]),
);

const draftSchema = new Schema<RateCardDraftDoc>(
    {
        singleton: { type: String, required: true, unique: true, enum: ["draft"] },
        currency: { type: String, required: true, default: rate_card_currency },
        pmShareBps: {
            type: Number,
            required: true,
            min: 0,
            max: rate_card_pm_share_max_bps,
            default: 0,
        },
        rates: { type: new Schema({ ...ratesSchema }, { _id: false }), required: true },
        version: { type: Number, required: true, default: 1, min: 1 },
        updatedBy: { type: Schema.Types.ObjectId, ref: "StaffUser" },
        updatedAt: { type: Date, required: true, default: () => new Date() },
    },
    { collection: "rate_card_drafts", versionKey: false, timestamps: false },
);

export const RateCardDraftModel = model<RateCardDraftDoc>("RateCardDraft", draftSchema);
