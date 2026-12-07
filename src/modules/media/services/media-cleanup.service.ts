import { env } from "@config/env.js";
import { isShuttingDown } from "@shared/lifecycle.js";
import { mediaStorage } from "@shared/media/cloudinary.storage.js";
import { logger } from "@utils/logger.js";
import { mediaRepository } from "@modules/media/repositories/media.repository.js";

/**
 * A tombstone younger than this may belong to a delete still in flight in the
 * request that created it; retrying it now would race that request.
 */
const deletion_grace_ms = 5 * 60_000;
const batch_size = 100;

/**
 * Retries deletions that Cloudinary did not confirm.
 *
 * `MediaService.remove` writes a `deleting` tombstone before touching storage,
 * so a crash, timeout or network failure leaves a durable record instead of a
 * paid-for orphan. This job is what eventually turns those tombstones into
 * real deletions: at boot (catching downtime) and then on an interval.
 *
 * An asset whose delete keeps failing stays a tombstone and is logged; nothing
 * is ever dropped silently.
 */
export class MediaCleanupService {
    private timer: NodeJS.Timeout | null = null;
    private active: Promise<void> | null = null;

    /** One bounded pass over the oldest tombstones. Returns the number removed. */
    public async sweep(): Promise<number> {
        if (!mediaStorage.isConfigured()) return 0;

        const staleBefore = new Date(Date.now() - deletion_grace_ms);
        const pending = await mediaRepository.findPendingDeletions(staleBefore, batch_size);
        let removed = 0;

        for (const asset of pending) {
            if (isShuttingDown()) break;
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

    /**
     * Starts the sweep. Safe to call twice; disabled when the interval is `0`
     * or storage is unconfigured.
     */
    public start(): void {
        const intervalMs = env.MEDIA_CLEANUP_INTERVAL_MS;
        if (this.timer || intervalMs <= 0 || !mediaStorage.isConfigured()) return;

        this.tick();
        this.timer = setInterval(() => this.tick(), intervalMs);
        this.timer.unref();
        logger.info({ intervalMs }, "media cleanup scheduled");
    }

    /** Stops the timer and waits for the pass already running, if any. */
    public async stop(): Promise<void> {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        await this.active;
    }

    private tick(): void {
        if (this.active) return;

        const run = (async (): Promise<void> => {
            try {
                await this.sweep();
            } catch (err) {
                logger.error({ err }, "media cleanup sweep failed");
            }
        })();

        this.active = run;
        void run.finally(() => {
            if (this.active === run) this.active = null;
        });
    }
}

export const mediaCleanup = new MediaCleanupService();
