import { v2 as cloudinary, type UploadApiOptions } from "cloudinary";
import { cloudinaryConfig, type CloudinaryConfig } from "@config/cloudinary.js";
import { BadRequestError, ServiceUnavailableError } from "@shared/errors/app.error.js";
import { isOwnedPublicId } from "@shared/media/media-paths.js";
import { logger } from "@utils/logger.js";
import { setTimeout as delay } from "node:timers/promises";

export type MediaResourceType = "image" | "video" | "raw" | "auto";

export interface UploadInput {
    /** The file itself; streamed, never written to disk. */
    readonly bytes: Buffer;
    /** Logical folder under the root, e.g. `avatars` or `documents`. */
    readonly scope: string;
    readonly filename?: string;
    readonly resourceType?: MediaResourceType;
}

export interface StoredMedia {
    /** Public HTTPS URL the browser loads. */
    readonly url: string;
    /** Cloudinary id; the only handle that can delete the file again. */
    readonly publicId: string;
    readonly resourceType: string;
    readonly format: string;
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
}

/** One asset as the storage account holds it, used by audits and pickers. */
export interface StoredMediaSummary extends StoredMedia {
    readonly scope: string;
    readonly createdAt: string;
}

export interface StoredMediaPage {
    readonly items: readonly StoredMediaSummary[];
    readonly nextCursor: string | null;
}

/** Cloudinary deletes are idempotent; retrying a transient failure is safe. */
const destroy_attempts = 3;
const destroy_backoff_ms = 250;
const upload_timeout_ms = 60_000;

interface CloudinaryResourceRow {
    readonly public_id: string;
    readonly secure_url: string;
    readonly resource_type?: string;
    readonly format?: string;
    readonly bytes?: number;
    readonly width?: number;
    readonly height?: number;
    readonly created_at?: string;
}

/**
 * Cloudinary uploads and deletes.
 *
 * Uploads are streamed straight from memory: the API process is stateless, so
 * a temporary file on disk would be a liability and an orphan after a crash.
 *
 * Every destructive call is fenced by {@link isOwnedPublicId}: an id outside
 * `CLOUDINARY_FOLDER` is refused locally, before the API sees it. That makes a
 * bug in a caller unable to erase another project's assets.
 *
 * Without credentials the adapter reports itself unconfigured; uploads fail
 * with 503 and the app still boots.
 */
export class CloudinaryStorage {
    private ready = false;

    public isConfigured(): boolean {
        return cloudinaryConfig !== null;
    }

    /**
     * Streams one file to Cloudinary.
     *
     * @throws {ServiceUnavailableError} when credentials are absent or the
     *         upload fails. Nothing is persisted locally on failure.
     */
    public async upload(input: UploadInput): Promise<StoredMedia> {
        const config = cloudinaryConfig;
        if (!config) {
            throw new ServiceUnavailableError("Media storage is not configured on this server");
        }
        if (input.bytes.byteLength === 0) {
            throw new BadRequestError("The uploaded file is empty");
        }

        this.configure(config);

        const options: UploadApiOptions = {
            folder: `${config.folder}/${input.scope}`,
            resource_type: input.resourceType ?? "auto",
            overwrite: false,
            unique_filename: true,
            invalidate: true,
            timeout: upload_timeout_ms,
            ...(input.filename ? { display_name: input.filename } : {}),
        };

        let uploaded: CloudinaryResourceRow;
        try {
            uploaded = await new Promise<CloudinaryResourceRow>((resolve, reject) => {
                const stream = cloudinary.uploader.upload_stream(options, (error, result) => {
                    if (error || !result) {
                        reject(
                            error instanceof Error
                                ? error
                                : new Error("cloudinary returned no upload result"),
                        );
                        return;
                    }
                    resolve(result);
                });
                stream.end(input.bytes);
            });
        } catch (err) {
            logger.error({ err, scope: input.scope }, "cloudinary upload failed");
            throw new ServiceUnavailableError("The file could not be uploaded", { cause: err });
        }

        logger.info(
            { publicId: uploaded.public_id, bytes: uploaded.bytes, scope: input.scope },
            "media uploaded",
        );

        return {
            url: uploaded.secure_url,
            publicId: uploaded.public_id,
            resourceType: uploaded.resource_type ?? input.resourceType ?? "image",
            format: uploaded.format ?? "",
            bytes: uploaded.bytes ?? input.bytes.byteLength,
            width: uploaded.width ?? 0,
            height: uploaded.height ?? 0,
        };
    }

    /**
     * Deletes one asset.
     *
     * A file that is already gone is treated as success: the caller asked for
     * it not to exist, and it does not. Transient failures are retried; a
     * failure that survives them is thrown so the caller keeps its record and
     * the cleanup sweep can try again.
     *
     * @returns `true` when the file was removed, `false` when it was not found.
     * @throws {BadRequestError} for a public id outside our folder.
     * @throws {ServiceUnavailableError} when storage is unconfigured or every
     *         attempt fails.
     */
    public async destroy(publicId: string): Promise<boolean> {
        if (!isOwnedPublicId(publicId)) {
            throw new BadRequestError("That file does not belong to this deployment", {
                errors: [{ field: "publicId", message: "Outside the configured media folder" }],
            });
        }
        const config = cloudinaryConfig;
        if (!config) {
            throw new ServiceUnavailableError("Media storage is not configured on this server");
        }
        this.configure(config);

        for (let attempt = 1; attempt <= destroy_attempts; attempt += 1) {
            try {
                const answer = (await cloudinary.uploader.destroy(publicId, {
                    invalidate: true,
                })) as { result?: string };

                if (answer.result === "not found") {
                    logger.warn({ publicId }, "cloudinary asset already absent");
                    return false;
                }

                logger.info({ publicId }, "media deleted");
                return true;
            } catch (err) {
                if (attempt === destroy_attempts) {
                    logger.error({ err, publicId, attempt }, "cloudinary delete failed");
                    throw new ServiceUnavailableError("The file could not be deleted", {
                        cause: err,
                    });
                }
                logger.warn({ err, publicId, attempt }, "cloudinary delete failed; retrying");
                await delay(destroy_backoff_ms * attempt);
            }
        }

        return false;
    }

    /**
     * Lists assets under the configured root, newest first.
     *
     * Used by audits (find files with no database row) and by admin pickers.
     */
    public async list(
        options: { scope?: string; cursor?: string; limit?: number } = {},
    ): Promise<StoredMediaPage> {
        if (!this.isConfigured()) {
            throw new ServiceUnavailableError("Media storage is not configured on this server");
        }

        const config = cloudinaryConfig;
        if (!config) {
            throw new ServiceUnavailableError("Media storage is not configured on this server");
        }
        this.configure(config);

        const root = config.folder;
        const prefix = options.scope ? `${root}/${options.scope}/` : `${root}/`;
        const limit = Math.min(Math.max(options.limit ?? 60, 1), 100);

        let answer: { resources?: CloudinaryResourceRow[]; next_cursor?: string };
        try {
            answer = (await cloudinary.api.resources({
                resource_type: "auto",
                type: "upload",
                prefix,
                max_results: limit,
                direction: "desc",
                ...(options.cursor ? { next_cursor: options.cursor } : {}),
            })) as { resources?: CloudinaryResourceRow[]; next_cursor?: string };
        } catch (err) {
            logger.error({ err, prefix }, "cloudinary listing failed");
            throw new ServiceUnavailableError("The media library could not be read", {
                cause: err,
            });
        }

        const items = (answer.resources ?? []).map((row): StoredMediaSummary => {
            const rest = row.public_id.startsWith(`${root}/`)
                ? row.public_id.slice(root.length + 1)
                : row.public_id;

            return {
                url: row.secure_url,
                publicId: row.public_id,
                scope: rest.includes("/") ? (rest.split("/")[0] ?? "general") : "general",
                resourceType: row.resource_type ?? "image",
                format: row.format ?? "",
                bytes: row.bytes ?? 0,
                width: row.width ?? 0,
                height: row.height ?? 0,
                createdAt: row.created_at ?? "",
            };
        });

        return { items, nextCursor: answer.next_cursor ?? null };
    }

    private configure(config: CloudinaryConfig): void {
        if (this.ready) return;

        cloudinary.config({
            cloud_name: config.cloudName,
            api_key: config.apiKey,
            api_secret: config.apiSecret,
            secure: true,
        });
        this.ready = true;
    }
}

export const mediaStorage = new CloudinaryStorage();
