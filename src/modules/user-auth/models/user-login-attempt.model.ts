import { Schema, model } from "mongoose";
import type { LoginAttemptDoc } from "@shared/security/login-throttle.service.js";

const userLoginAttemptSchema = new Schema<LoginAttemptDoc>(
    {
        _id: { type: String, required: true },
        failures: { type: Number, required: true, min: 0 },
        lastFailedAt: { type: Date, required: true },
        expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
    },
    { collection: "user_login_attempts", versionKey: false },
);

export const UserLoginAttemptModel = model<LoginAttemptDoc>(
    "UserLoginAttempt",
    userLoginAttemptSchema,
);
