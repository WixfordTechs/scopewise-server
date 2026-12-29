import { Schema, model, type Types } from "mongoose";

/**
 * Per-customer in-app notification preferences (X-NOT-01, M12-T08, R3-08; N-NOT-03).
 *
 * Only the three optional categories live here: messages, bids and delivery updates. Payment, dispute,
 * moderation and account notices are always on and are deliberately not fields in this collection. A
 * missing row means every category is on, so a new account never loses notices silently. Every read
 * and write is scoped by the session's userId, never by client input.
 */
export interface NotificationPreferenceDoc {
    readonly _id: Types.ObjectId;
    userId: Types.ObjectId;
    messages: boolean;
    bids: boolean;
    delivery: boolean;
    createdAt: Date;
    updatedAt: Date;
}

const schema = new Schema<NotificationPreferenceDoc>(
    {
        userId: { type: Schema.Types.ObjectId, required: true },
        messages: { type: Boolean, required: true, default: true },
        bids: { type: Boolean, required: true, default: true },
        delivery: { type: Boolean, required: true, default: true },
    },
    {
        collection: "notification_preferences",
        timestamps: true,
        versionKey: false,
    },
);

schema.index({ userId: 1 }, { unique: true });

export const NotificationPreferenceModel = model<NotificationPreferenceDoc>(
    "NotificationPreference",
    schema,
);
