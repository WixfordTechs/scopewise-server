import { Schema, model, type Types } from "mongoose";

/** Where a push token came from; useful when shaping a payload per platform. */
export const device_platforms = ["web", "android", "ios"] as const;
export type DevicePlatform = (typeof device_platforms)[number];

/**
 * One browser or app installation that can receive push notifications.
 *
 * The token belongs to the *installation*, not the account: when somebody else
 * signs in on the same browser the row moves to the new owner instead of being
 * duplicated. The unique index on `token` alone is what enforces that, and it
 * is also why a shared device never receives another person's notification.
 */
export interface DeviceTokenDoc {
    readonly _id: Types.ObjectId;
    ownerId: Types.ObjectId;
    /** FCM registration token, unique across the collection. */
    token: string;
    platform: DevicePlatform;
    /** Human label for a "your devices" list, e.g. "Chrome on Windows". */
    deviceName: string;
    /** FCM rejected the token permanently; it must stop being used. */
    active: boolean;
    /** Refreshed on registration and on every successful send. */
    lastSeenAt: Date;
    createdAt: Date;
    updatedAt: Date;
}

const deviceTokenSchema = new Schema<DeviceTokenDoc>(
    {
        ownerId: { type: Schema.Types.ObjectId, required: true, index: true },
        token: { type: String, required: true, trim: true },
        platform: {
            type: String,
            enum: { values: [...device_platforms], message: "{VALUE} is not a supported platform" },
            default: "web",
        },
        deviceName: { type: String, default: "", maxlength: 120, trim: true },
        active: { type: Boolean, default: true, required: true },
        lastSeenAt: { type: Date, default: () => new Date() },
    },
    { timestamps: true },
);

// One row per installation, so a token can transfer between accounts.
deviceTokenSchema.index({ token: 1 }, { unique: true });
// Sending is always "every active token of these owners".
deviceTokenSchema.index({ ownerId: 1, active: 1 });

export const DeviceTokenModel = model<DeviceTokenDoc>("DeviceToken", deviceTokenSchema);
