import { Schema, model } from "mongoose";

/** A row two transactions both write, so MongoDB serialises them (balance checks cannot race). */
const schema = new Schema(
    { key: { type: String, required: true, unique: true }, n: { type: Number, default: 0 } },
    {
        collection: "money_locks",
        versionKey: false,
    },
);
export const MoneyLockModel = model("MoneyLock", schema);
