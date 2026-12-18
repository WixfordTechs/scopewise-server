import { Schema, model, type Types } from "mongoose";
import { media_delivery_types, type MediaDeliveryType } from "@shared/media/media-delivery.js";

/** `deleting` means the row is a tombstone: storage deletion is still owed. */
export const media_statuses = ["active", "deleting"] as const;
export type MediaStatus = (typeof media_statuses)[number];

export const media_resource_types = ["image", "video", "raw"] as const;
export type MediaResourceType = (typeof media_resource_types)[number];

/**
 * A file this deployment owns in Cloudinary.
 *
 * The row is the record of truth for "what may be deleted": no asset is
 * destroyed without an `active` row being moved to `deleting` first, so a
 * crash mid-delete is recoverable by the sweep instead of leaking storage.
 */
export interface MediaDoc {
    readonly _id: Types.ObjectId;
    /** Cloudinary public id; unique so one asset is tracked once. */
    publicId: string;
    url: string;
    /** Logical folder under `CLOUDINARY_FOLDER`, e.g. `avatars`. */
    scope: string;
    resourceType: MediaResourceType;
    /** `upload` is public; `private`/`authenticated` only answer a signed request (X-FILE-02). */
    deliveryType: MediaDeliveryType;
    format: string;
    bytes: number;
    width: number;
    height: number;
    status: MediaStatus;
    /** Owning user, once authentication lands. */
    ownerId?: Types.ObjectId;
    createdAt: Date;
    updatedAt: Date;
}

const mediaSchema = new Schema<MediaDoc>(
    {
        publicId: { type: String, required: true, unique: true, trim: true },
        url: { type: String, required: true, trim: true },
        scope: {
            type: String,
            required: true,
            trim: true,
            lowercase: true,
            index: true,
            match: /^[a-z0-9][a-z0-9_-]{0,31}$/,
        },
        resourceType: { type: String, enum: media_resource_types, required: true },
        deliveryType: {
            type: String,
            enum: media_delivery_types,
            default: "upload",
            required: true,
        },
        format: { type: String, default: "" },
        bytes: { type: Number, required: true, min: 0 },
        width: { type: Number, default: 0, min: 0 },
        height: { type: Number, default: 0, min: 0 },
        status: { type: String, enum: media_statuses, default: "active", required: true },
        ownerId: { type: Schema.Types.ObjectId, index: true },
    },
    { timestamps: true },
);

// The cleanup sweep reads exactly this: oldest tombstones first.
mediaSchema.index({ status: 1, updatedAt: 1 });

export const MediaModel = model<MediaDoc>("Media", mediaSchema);
