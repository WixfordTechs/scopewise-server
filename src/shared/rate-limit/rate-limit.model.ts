import { Schema, model } from "mongoose";

export interface RateLimitDoc {
    readonly _id: string;
    hits: number;
    resetAt: Date;
}

const rateLimitSchema = new Schema<RateLimitDoc>(
    {
        _id: { type: String, required: true },
        hits: { type: Number, required: true },
        resetAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
    },
    { collection: "rate_limits", versionKey: false },
);

export const RateLimitModel = model<RateLimitDoc>("RateLimit", rateLimitSchema);
