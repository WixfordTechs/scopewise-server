import { Schema, model, type Types } from "mongoose";

/**
 * One staff notification addressed to exactly one staff member.
 *
 * The store itself arrives with M2-T07; this schema only fixes the recipient
 * boundary the M4-T04 feed relies on: every read is scoped by `recipientId`
 * taken from the authenticated session, never from client input. Field-level
 * production policy (generation, delivery, retention, read state) is NOT
 * decided here — X-NOT-01 stays open.
 */
export interface StaffNotificationDoc {
    readonly _id: Types.ObjectId;
    recipientId: Types.ObjectId;
    title: string;
    subtitle: string;
    icon: "clock" | "queue" | "flag" | "swap" | "mega" | "shield" | "card" | "log";
    tone: "red" | "blue" | "amber" | "green" | "violet";
    href: string;
    readAt?: Date;
    /** Outbox event that produced this row; unique when present (at-least-once guard). */
    sourceEventId?: string;
    createdAt: Date;
}

const staffNotificationSchema = new Schema<StaffNotificationDoc>(
    {
        recipientId: { type: Schema.Types.ObjectId, required: true, index: true },
        title: { type: String, required: true, trim: true, maxlength: 200 },
        subtitle: { type: String, trim: true, maxlength: 500, default: "" },
        icon: {
            type: String,
            enum: ["clock", "queue", "flag", "swap", "mega", "shield", "card", "log"],
            required: true,
        },
        tone: {
            type: String,
            enum: ["red", "blue", "amber", "green", "violet"],
            required: true,
        },
        href: { type: String, required: true, trim: true, maxlength: 500 },
        readAt: Date,
        sourceEventId: { type: String, trim: true, maxlength: 128 },
    },
    {
        collection: "staff_notifications",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);

// Newest first per recipient — the feed order.
staffNotificationSchema.index({ recipientId: 1, createdAt: -1, _id: -1 });
// One outbox event produces at most one staff notification (redelivery-safe).
staffNotificationSchema.index({ sourceEventId: 1 }, { unique: true, sparse: true });

export const StaffNotificationModel = model<StaffNotificationDoc>(
    "StaffNotification",
    staffNotificationSchema,
);
