import { env } from "@config/env.js";
import { mediaStorage } from "@shared/media/cloudinary.storage.js";
import type { JobDefinition } from "@shared/jobs/job.types.js";
import { logger } from "@utils/logger.js";
import { mediaRepository } from "@modules/media/repositories/media.repository.js";

// A younger tombstone may belong to a delete still in flight in its request.
const deletion_grace_ms = 5 * 60_000;
const batch_size = 100;

export class MediaCleanupService {
    /** One bounded pass over the oldest tombstones. Returns the number removed. */
    public async sweep(signal?: AbortSignal): Promise<number> {
        if (!mediaStorage.isConfigured()) return 0;

        const staleBefore = new Date(Date.now() - deletion_grace_ms);
        const pending = await mediaRepository.findPendingDeletions(staleBefore, batch_size);
        let removed = 0;

        for (const asset of pending) {
            if (signal?.aborted) break;
            try {
                await mediaStorage.destroy(asset.publicId);
                await mediaRepository.deleteById(asset._id);
                removed += 1;
            } catch (err) {
                logger.error(
                    { err, publicId: asset.publicId },
                    "pending media deletion failed; it will be retried",
                );
            }
        }

        if (removed > 0) logger.info({ removed }, "media cleanup removed pending deletions");
        return removed;
    }
}

export const mediaCleanup = new MediaCleanupService();

export const mediaCleanupJob: JobDefinition = {
    name: "media-cleanup",
    intervalMs: env.MEDIA_CLEANUP_INTERVAL_MS,
    isEnabled: () => env.MEDIA_CLEANUP_INTERVAL_MS > 0 && mediaStorage.isConfigured(),
    run: async ({ signal }) => {
        await mediaCleanup.sweep(signal);
    },
};
