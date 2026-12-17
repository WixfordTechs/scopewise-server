import { Schema, model, type Types } from "mongoose";

/** What a file can hang off. Membership of the resource is what decides who may read the file (R5-01). */
export const attachment_resources = ["project", "message", "dispute"] as const;
export type AttachmentResource = (typeof attachment_resources)[number];

/**
 * Whether the bytes were checked for malware. Nothing scans today (the owner's decision is that a scanner is
 * required before launch, X-FILE-01), so a fresh file is `unscanned` and the screen says so rather than claiming a
 * check that never ran. The quarantine path exists for the day a scanner answers (N-FILE-01).
 */
export const attachment_scan_states = ["unscanned", "clean", "quarantined"] as const;
export type AttachmentScanState = (typeof attachment_scan_states)[number];

/**
 * One uploaded file, as the product sees it: bytes live in storage, this row says who uploaded it and what it
 * belongs to. A row whose resource is gone is an orphan, and the sweep removes it after seven days (N-FILE-01).
 *
 * `url` is the storage address the browser loads. It is public on Cloudinary today (X-FILE-02: the owner kept the
 * existing adapter and recorded the risk), so reaching this row is authorization, and the address itself is not a
 * secret. Swapping the adapter for short-lived signed URLs is R5's open follow-up, not something this code claims.
 */
export interface AttachmentDoc {
    readonly _id: Types.ObjectId;
    /** The storage row that owns the bytes, so deleting a file goes through the media lifecycle. */
    mediaId: Types.ObjectId;
    publicId: string;
    url: string;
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
        mediaId: { type: Schema.Types.ObjectId, required: true },
        publicId: { type: String, required: true, trim: true },
        url: { type: String, required: true, trim: true },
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
