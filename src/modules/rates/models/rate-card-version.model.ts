import { Schema, model, type Types } from "mongoose";
import { rate_card_roles, type RateCardRole } from "@modules/rates/rate-card.constants.js";

/**
 * One **published** platform rate card (M9-T04).
 *
 * Immutable, like a library version: an estimate that was priced from card 3 can always be explained with the
 * amounts card 3 carried. `checksum` is what lets the screen say whether the draft differs from what is live.
 */
export interface RateCardVersionDoc {
    readonly _id: Types.ObjectId;
    readonly version: number;
    readonly currency: string;
    readonly pmShareBps: number;
    readonly rates: Readonly<Record<RateCardRole, number>>;
    readonly checksum: string;
    readonly note: string | null;
    readonly publishedBy: Types.ObjectId;
    readonly publishedAt: Date;
}

const ratesSchema = Object.fromEntries(
    rate_card_roles.map((role) => [role, { type: Number, required: true }]),
);

const versionSchema = new Schema<RateCardVersionDoc>(
    {
        version: { type: Number, required: true, unique: true, min: 1 },
        currency: { type: String, required: true },
        pmShareBps: { type: Number, required: true },
        rates: { type: new Schema({ ...ratesSchema }, { _id: false }), required: true },
        checksum: { type: String, required: true },
        note: { type: String, default: null },
        publishedBy: { type: Schema.Types.ObjectId, ref: "StaffUser", required: true },
        publishedAt: { type: Date, required: true, default: () => new Date() },
    },
    { collection: "rate_card_versions", versionKey: false, timestamps: false },
);

versionSchema.index({ publishedAt: -1 });

export const RateCardVersionModel = model<RateCardVersionDoc>("RateCardVersion", versionSchema);
