import { Types } from "mongoose";
import {
    BadRequestError,
    InvalidIdError,
    ServiceUnavailableError,
    UnprocessableEntityError,
} from "@shared/errors/app.error.js";
import { validateFileBytes } from "@shared/media/file-sniff.js";
import { mediaStorage } from "@shared/media/cloudinary.storage.js";
import { publicIdFromUrl, uploadedUrls } from "@shared/media/media-paths.js";
import { logger } from "@utils/logger.js";
import type { MediaResourceType } from "@modules/media/models/media.model.js";
import type { MediaDeliveryType } from "@shared/media/media-delivery.js";
import { mediaRepository } from "@modules/media/repositories/media.repository.js";

/** Folder names are lowercase slugs so they map cleanly onto Cloudinary paths. */
export const media_scope_pattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Upload ceiling; images, documents and short videos all fit comfortably. */
const max_upload_bytes = 10 * 1024 * 1024;

export interface UploadMediaInput {
    readonly bytes: Buffer;
    readonly scope: string;
    readonly filename?: string;
    readonly resourceType?: MediaResourceType;
    /** Owning user id, once authentication is wired up. */
    readonly ownerId?: string;
    /** `private` for confidential files; defaults to `upload` (public) for the older callers. */
    readonly deliveryType?: MediaDeliveryType;
}

/** The safe shape returned to callers; storage internals stay internal. */
export interface MediaAsset {
    readonly id: string;
    readonly publicId: string;
    readonly url: string;
    readonly scope: string;
    readonly resourceType: MediaResourceType;
    readonly deliveryType: MediaDeliveryType;
    readonly format: string;
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
    readonly createdAt: string;
}

/**
 * Owns the lifecycle of uploaded files.
 *
 * The invariant is simple and enforced here: **a file exists only while its
 * database row exists**. Upload writes the row after the bytes land; delete
 * marks the row `deleting`, destroys the asset, then removes the row. A delete
 * that Cloudinary does not confirm leaves the tombstone behind for
 * {@link MediaCleanupService} to retry, so a failed call cannot silently turn
 * into paid-for garbage.
 */
export class MediaService {
    /**
     * Uploads one file and records it.
     *
     * If the row cannot be written, the just-uploaded asset is destroyed
     * immediately: an upload nobody can find is the same leak by another name.
     */
    public static async upload(input: UploadMediaInput): Promise<MediaAsset> {
        if (!mediaStorage.isConfigured()) {
            throw new ServiceUnavailableError("Media storage is not configured on this server");
        }
        if (!media_scope_pattern.test(input.scope)) {
            throw new BadRequestError("Unknown media folder", {
                errors: [{ field: "scope", message: "Use a lowercase slug such as avatars" }],
            });
        }
        if (input.bytes.byteLength === 0) {
            throw new BadRequestError("The uploaded file is empty", {
                errors: [{ field: "file", message: "The file is empty" }],
            });
        }
        if (input.bytes.byteLength > max_upload_bytes) {
            throw new UnprocessableEntityError(
                `The file is larger than ${Math.round((max_upload_bytes / 1024) * 1024)} MB`,
                { errors: [{ field: "file", message: "Use a smaller file" }] },
            );
        }
        // Content must match its declared type — an executable renamed to
        // .png (or any spoofed upload) is rejected before storage is touched.
        const validation = validateFileBytes(input.bytes, input.filename);
        if (!validation.ok) {
            throw new BadRequestError(validation.reason, {
                errors: [{ field: "file", message: validation.reason }],
            });
        }
        if (input.ownerId !== undefined && !Types.ObjectId.isValid(input.ownerId)) {
            throw new InvalidIdError("Invalid owner id");
        }

        const stored = await mediaStorage.upload({
            bytes: input.bytes,
            scope: input.scope,
            ...(input.filename !== undefined && { filename: input.filename }),
            ...(input.resourceType !== undefined && { resourceType: input.resourceType }),
            ...(input.deliveryType !== undefined && { deliveryType: input.deliveryType }),
        });

        try {
            const created = await mediaRepository.create({
                publicId: stored.publicId,
                url: stored.url,
                scope: input.scope,
                resourceType: stored.resourceType as MediaResourceType,
                deliveryType: stored.deliveryType,
                format: stored.format,
                bytes: stored.bytes,
                width: stored.width,
                height: stored.height,
                status: "active",
                ...(input.ownerId !== undefined && {
                    ownerId: new Types.ObjectId(input.ownerId),
                }),
            });

            return {
                id: String(created._id),
                publicId: created.publicId,
                url: created.url,
                scope: created.scope,
                resourceType: created.resourceType,
                deliveryType: created.deliveryType,
                format: created.format,
                bytes: created.bytes,
                width: created.width,
                height: created.height,
                createdAt: created.createdAt.toISOString(),
            };
        } catch (err) {
            await mediaStorage.destroy(stored.publicId).catch((rollbackError: unknown) => {
                logger.error(
                    { err: rollbackError, publicId: stored.publicId },
                    "could not roll back an untracked upload",
                );
            });
            throw err;
        }
    }

    /**
     * Deletes an asset and its row.
     *
     * Order matters: the tombstone is written before the bytes are destroyed,
     * and the row is removed only after Cloudinary confirms. Doing it the other
     * way round is exactly how storage fills with files nobody references.
     *
     * @returns `true` when a tracked row was deleted, `false` when the asset was
     *          already gone or was never tracked.
     */
    public static async remove(publicId: string): Promise<boolean> {
        const id = typeof publicId === "string" ? publicId.trim() : "";
        if (!id) {
            throw new BadRequestError("A media public id is required", {
                errors: [{ field: "publicId", message: "A media public id is required" }],
            });
        }
        if (!mediaStorage.isConfigured()) {
            throw new ServiceUnavailableError("Media storage is not configured on this server");
        }

        const asset = await mediaRepository.findOne({ publicId: id });

        if (asset && asset.status !== "deleting") {
            await mediaRepository.updateById(asset._id, { status: "deleting" });
        }

        // Throws when the destroy cannot be confirmed, which intentionally
        // leaves the tombstone in place for the sweep.
        await mediaStorage.destroy(id);

        if (asset) await mediaRepository.deleteById(asset._id);

        logger.info({ publicId: id, tracked: Boolean(asset) }, "media removed");
        return Boolean(asset);
    }

    /** Deletes by database id; a missing id is `false`, not an error. */
    public static async removeById(id: string): Promise<boolean> {
        const asset = await mediaRepository.findById(id);
        if (!asset) return false;
        return MediaService.remove(asset.publicId);
    }

    /**
     * Deletes the uploads a save dropped.
     *
     * Call after a document is written, with the records as they were before
     * and after: an owned URL that disappeared is destroyed through
     * {@link remove}, so its row goes too. A failure here is thrown rather than
     * swallowed — the caller decides whether to fail the save, and nothing is
     * leaked without a trace.
     *
     * @returns How many assets were removed from storage.
     */
    public static async discardRemoved(
        before: readonly unknown[],
        after: readonly unknown[],
    ): Promise<number> {
        if (!mediaStorage.isConfigured()) return 0;

        const kept = uploadedUrls(after);
        let removed = 0;

        for (const url of uploadedUrls(before)) {
            if (kept.has(url)) continue;

            const publicId = publicIdFromUrl(url);
            if (!publicId) continue;

            const tracked = await MediaService.remove(publicId);
            removed += 1;
            logger.info({ publicId, tracked }, "removed dropped upload");
        }

        return removed;
    }
}
