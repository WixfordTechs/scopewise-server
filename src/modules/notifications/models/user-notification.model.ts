import { Schema, model, type Types } from "mongoose";

/**
 * One in-app notification for one customer (X-NOT-01: in-app bell only; M12-T08).
 *
 * Every read and write is scoped by `userId` taken from the session. `sourceEventId` makes the outbox's
 * at-least-once delivery safe: one event produces at most one row. Text is display-only and never carries a free
 * text reason, a credential or another person's data; the detail lives behind `href`.
 */
export interface UserNotificationDoc {
    readonly _id: Types.ObjectId;
    userId: Types.ObjectId;
    kind: string;
    title: string;
    subtitle: string;
    href: string;
    readAt?: Date;
    sourceEventId?: string;
    createdAt: Date;
}

const schema = new Schema<UserNotificationDoc>(
    {
        userId: { type: Schema.Types.ObjectId, required: true },
        kind: { type: String, required: true, maxlength: 60 },
        title: { type: String, required: true, trim: true, maxlength: 200 },
        subtitle: { type: String, trim: true, maxlength: 500, default: "" },
        href: { type: String, required: true, trim: true, maxlength: 500 },
        readAt: Date,
        sourceEventId: { type: String, trim: true, maxlength: 128 },
    },
    {
        collection: "user_notifications",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);

schema.index({ userId: 1, createdAt: -1, _id: -1 });
schema.index({ userId: 1, readAt: 1 });
schema.index({ sourceEventId: 1 }, { unique: true, sparse: true });

export const UserNotificationModel = model<UserNotificationDoc>("UserNotification", schema);
