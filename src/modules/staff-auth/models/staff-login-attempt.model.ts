import { Schema, model } from "mongoose";

export interface StaffLoginAttemptDoc {
    readonly _id: string;
    failures: number;
    lastFailedAt: Date;
    expiresAt: Date;
}

const staffLoginAttemptSchema = new Schema<StaffLoginAttemptDoc>(
    {
        _id: { type: String, required: true },
        failures: { type: Number, required: true, min: 0 },
        lastFailedAt: { type: Date, required: true },
        expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
    },
    { collection: "staff_login_attempts", versionKey: false },
);

export const StaffLoginAttemptModel = model<StaffLoginAttemptDoc>(
    "StaffLoginAttempt",
    staffLoginAttemptSchema,
);
