import { Schema, model, type Types } from "mongoose";
import { media_delivery_types, type MediaDeliveryType } from "@shared/media/media-delivery.js";

/** What a file can hang off. Membership of the resource is what decides who may read the file (R5-01). */
export const attachment_resources = ["project", "message", "dispute"] as const;
export type AttachmentResource = (typeof attachment_resources)[number];

/**
 * Whether the bytes were checked for malware (X-FILE-01, decided 2026-12-19). A new upload is scanned before storage:
 * `clean` files are stored and served; an `infected` file becomes a `quarantined` row with no stored bytes (kept 30
 * days, N-FILE-01) and is never listed or linked. `unscanned` remains for rows written before scanning existed.
 */
export const attachment_scan_states = ["unscanned", "clean", "quarantined"] as const;
export type AttachmentScanState = (typeof attachment_scan_states)[number];

/**
 * One uploaded file, as the product sees it: bytes live in storage, this row says who uploaded it and what it
 * belongs to. A row whose resource is gone is an orphan, and the sweep removes it after seven days (N-FILE-01).
 *
 * Project files are stored private (X-FILE-02): the bytes have no open address, and every read mints a short-lived
 * signed link. `url` is the raw address storage returned at upload (kept for the media lifecycle) and is never
 * handed to a browser; the API returns the signed link instead. Rows written before private delivery default to
 * `upload` (public) — `private` is what every new project file gets.
 */
export interface AttachmentDoc {
    readonly _id: Types.ObjectId;
    /** The storage row that owns the bytes, so deleting a file goes through the media lifecycle. Null when quarantined. */
    mediaId: Types.ObjectId | null;
    /** Storage id; null for a quarantined row because the bytes are never uploaded to Cloudinary. */
    publicId: string | null;
    /** The storage address as returned at upload; not a deliverable link. Null when quarantined. */
    url: string | null;
    /** Cloudinary's `resource_type` (image, video, raw), needed to sign a link. */
    storageType: string;
    /** The file's format (pdf, png, …), needed to sign a link. */
    format: string;
    /** How the asset is stored: `private` for every project file since X-FILE-02 private delivery. */
    deliveryType: MediaDeliveryType;
    /** The name the uploader's device gave it; display only, and filtered for contact details (D8). */
    filename: string;
    contentType: string;
    bytes: number;
    ownerId: Types.ObjectId;
    /** Null while an upload is being attached in the same request; a row that stays null is an orphan. */
    resourceType: AttachmentResource | null;
    resourceId: Types.ObjectId | null;
    scan: AttachmentScanState;
    /** Set when the file is deleted: the row stays until storage confirms, as the media lifecycle requires. */
    deletedAt: Date | null;
    createdAt: Date;
}

const schema = new Schema<AttachmentDoc>(
    {
        mediaId: { type: Schema.Types.ObjectId, default: null },
        publicId: { type: String, trim: true, default: null },
        url: { type: String, trim: true, default: null },
        storageType: { type: String, default: "raw", required: true },
        format: { type: String, default: "", trim: true },
        deliveryType: {
            type: String,
            enum: media_delivery_types,
            default: "private",
            required: true,
        },
        filename: { type: String, required: true, trim: true, maxlength: 255 },
        contentType: { type: String, default: "application/octet-stream", maxlength: 120 },
        bytes: { type: Number, required: true, min: 0 },
        ownerId: { type: Schema.Types.ObjectId, required: true },
        resourceType: { type: String, enum: [...attachment_resources, null], default: null },
        resourceId: { type: Schema.Types.ObjectId, default: null },
        scan: { type: String, enum: attachment_scan_states, default: "unscanned" },
        deletedAt: { type: Date, default: null },
    },
    {
        collection: "media_attachments",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
// The list of one resource's files, newest first.
schema.index({ resourceType: 1, resourceId: 1, createdAt: -1, _id: -1 });
// The orphan sweep reads exactly this: unclaimed or dropped rows, oldest first.
schema.index({ resourceId: 1, createdAt: 1 });

export const AttachmentModel = model<AttachmentDoc>("MediaAttachment", schema);
