import { v2 as cloudinary, type UploadApiOptions } from "cloudinary";
import { cloudinaryConfig, type CloudinaryConfig } from "@config/cloudinary.js";
import { BadRequestError, ServiceUnavailableError } from "@shared/errors/app.error.js";
import { isOwnedPublicId } from "@shared/media/media-paths.js";
import { media_delivery_types, type MediaDeliveryType } from "@shared/media/media-delivery.js";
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
    /** Defaults to `upload` (public) so existing callers keep their behaviour; confidential files ask for `private`. */
    readonly deliveryType?: MediaDeliveryType;
}

export interface StoredMedia {
    /** The address storage returned. For a private asset this is not reachable without a signature. */
    readonly url: string;
    /** Cloudinary id; the only handle that can delete the file again. */
    readonly publicId: string;
    readonly resourceType: string;
    readonly format: string;
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
    /** The delivery type the asset was stored under. */
    readonly deliveryType: MediaDeliveryType;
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
    readonly type?: string;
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
     * Read-only operational probe for readiness reporting.
     *
     * Uses Cloudinary's lightweight ping endpoint with a short timeout; the caller decides whether
     * an unavailable optional storage dependency blocks traffic (it does not).
     */
    public async healthCheck(): Promise<void> {
        const config = cloudinaryConfig;
        if (!config) {
            throw new ServiceUnavailableError("Media storage is not configured on this server");
        }
        this.configure(config);
        const timeoutMs = 2_000;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const answer = await new Promise<unknown>((resolve, reject) => {
                timer = setTimeout(
                    () => reject(new Error("media storage health check timed out")),
                    timeoutMs,
                );
                void cloudinary.api.ping({ timeout: timeoutMs }).then(resolve, reject);
            });
            if (
                !answer ||
                typeof answer !== "object" ||
                (answer as { status?: unknown }).status !== "ok"
            ) {
                throw new Error("media storage health check returned an unexpected answer");
            }
        } finally {
            if (timer) clearTimeout(timer);
        }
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

        const deliveryType = input.deliveryType ?? "upload";
        const options: UploadApiOptions = {
            folder: `${config.folder}/${input.scope}`,
            resource_type: input.resourceType ?? "auto",
            type: deliveryType,
            overwrite: false,
            unique_filename: true,
            invalidate: true,
            timeout: upload_timeout_ms,
            ...(input.filename ? { display_name: input.filename } : {}),
        };

        let uploaded: CloudinaryResourceRow;
        try {
            uploaded = await new Promise<CloudinaryResourceRow>((resolve, reject) => {
                let settled = false;
                let timer: ReturnType<typeof setTimeout> | undefined;
                const settle = (error: Error | null, result?: CloudinaryResourceRow): void => {
                    if (settled) return;
                    settled = true;
                    if (timer) clearTimeout(timer);
                    if (error) reject(error);
                    else resolve(result!);
                };
                const stream = cloudinary.uploader.upload_stream(options, (error, result) => {
                    if (error || !result) {
                        settle(
                            error instanceof Error
                                ? error
                                : new Error("cloudinary returned no upload result"),
                        );
                        return;
                    }
                    settle(null, result);
                });
                // A hung upload stream otherwise keeps the request's 10 MB buffer and socket alive until the
                // request timeout fires; the SDK timeout option is not a hard guarantee for upload_stream.
                stream.once("error", (cause) => settle(cause));
                if (!settled) {
                    timer = setTimeout(() => {
                        settle(
                            new Error(`cloudinary upload timed out after ${upload_timeout_ms} ms`),
                        );
                        stream.destroy();
                    }, upload_timeout_ms);
                    timer.unref?.();
                }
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
            deliveryType,
        };
    }

    /**
     * A time-limited signed link to one stored file (X-FILE-02).
     *
     * Private and authenticated assets have no open address, so the link is a signed request to Cloudinary's API
     * carrying `expires_at`; once that moment passes the service refuses it. The link is minted per read, so a
     * copied one is the only thing its lifetime has to outlive. Nothing is stored: the browser loads and the address
     * goes away.
     */
    public signedDownloadUrl(input: {
        publicId: string;
        resourceType: string;
        format: string;
        deliveryType: MediaDeliveryType;
        ttlSeconds: number;
    }): { url: string; expiresAt: string } {
        const config = cloudinaryConfig;
        if (!config) {
            throw new ServiceUnavailableError("Media storage is not configured on this server");
        }
        this.configure(config);

        const expiresAtSeconds = Math.floor(Date.now() / 1000) + input.ttlSeconds;
        const knownFormat =
            input.format.trim().toLowerCase() ||
            (input.publicId.includes(".") ? input.publicId.split(".").pop()! : "");
        // Raw assets keep their extension in the public id, while the download endpoint wants id and format apart.
        // Stripping a matching suffix makes both shapes (with and without it) ask for the same file.
        const suffix = knownFormat ? `.${knownFormat}` : "";
        const publicId =
            suffix && input.publicId.toLowerCase().endsWith(suffix)
                ? input.publicId.slice(0, -suffix.length)
                : input.publicId;

        const url = cloudinary.utils.private_download_url(publicId, knownFormat, {
            resource_type: input.resourceType,
            type: input.deliveryType,
            expires_at: expiresAtSeconds,
        });

        return { url, expiresAt: new Date(expiresAtSeconds * 1000).toISOString() };
    }

    /**
     * Converts a legacy public (`upload`) asset to `private` without changing its public id (X-FILE-02 follow-up).
     *
     * Cloudinary's rename API can change the delivery type when `to_type` is set; passing the same public id keeps
     * every stored reference valid while the old public URL stops working. A rerun finds the asset already private
     * (for example after a partial migration) and reports `already_private` instead of failing.
     */
    public async makePrivate(input: {
        publicId: string;
        resourceType: string;
    }): Promise<"converted" | "already_private"> {
        if (!isOwnedPublicId(input.publicId)) {
            throw new BadRequestError("That file does not belong to this deployment", {
                errors: [{ field: "publicId", message: "Outside the configured media folder" }],
            });
        }
        const config = cloudinaryConfig;
        if (!config) {
            throw new ServiceUnavailableError("Media storage is not configured on this server");
        }
        this.configure(config);
        const resourceType = ["image", "video", "raw"].includes(input.resourceType)
            ? input.resourceType
            : "raw";
        try {
            await cloudinary.uploader.rename(input.publicId, input.publicId, {
                resource_type: resourceType,
                type: "upload",
                to_type: "private",
                invalidate: true,
                overwrite: false,
            });
            logger.info({ publicId: input.publicId }, "media converted to private");
            return "converted";
        } catch (err) {
            // A rerun after a partial failure finds the bytes already under `private`; confirm before failing.
            try {
                const existing: unknown = await cloudinary.api.resource(input.publicId, {
                    resource_type: resourceType,
                    type: "private",
                });
                if (existing) {
                    logger.warn({ publicId: input.publicId }, "media is already private");
                    return "already_private";
                }
            } catch {
                // Fall through to the original failure below.
            }
            logger.error(
                { err, publicId: input.publicId },
                "cloudinary conversion to private failed",
            );
            throw new ServiceUnavailableError("The file could not be converted to private", {
                cause: err,
            });
        }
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
                deliveryType: media_delivery_types.includes(row.type as MediaDeliveryType)
                    ? (row.type as MediaDeliveryType)
                    : "upload",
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
