import { Schema, model, type Types } from "mongoose";

/** Money settings an admin edits (N-FIN-01). One row; absent means the launch default in `money.constants.ts`. */
export interface MoneySettingsDoc {
    singleton: "settings";
    minimumPayoutMinor: number;
    version: number;
    updatedBy: Types.ObjectId | null;
    updatedAt: Date;
}

const schema = new Schema<MoneySettingsDoc>(
    {
        singleton: { type: String, enum: ["settings"], default: "settings", unique: true },
        minimumPayoutMinor: { type: Number, required: true, min: 1, validate: Number.isInteger },
        version: { type: Number, required: true, min: 1 },
        updatedBy: { type: Schema.Types.ObjectId, default: null },
        updatedAt: { type: Date, required: true },
    },
    { collection: "money_settings", versionKey: false, timestamps: false },
);

export const MoneySettingsModel = model<MoneySettingsDoc>("MoneySettings", schema);
