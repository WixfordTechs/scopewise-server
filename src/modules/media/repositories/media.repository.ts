import { BaseRepository } from "@repositories/base.repository.js";
import { MediaModel, type MediaDoc } from "@modules/media/models/media.model.js";

/**
 * Persistence for owned media.
 *
 * Only the queries that need semantics beyond plain CRUD live here; everything
 * else comes from {@link BaseRepository}.
 */
export class MediaRepository extends BaseRepository<MediaDoc> {
    constructor() {
        super(MediaModel);
    }

    /**
     * Tombstones old enough to retry.
     *
     * The grace window keeps the sweep from racing a delete that is still in
     * flight in the request that created the tombstone.
     */
    public findPendingDeletions(updatedBefore: Date, limit = 100): Promise<MediaDoc[]> {
        return this.findMany(
            { status: "deleting", updatedAt: { $lt: updatedBefore } },
            { sort: "updatedAt", limit },
        );
    }
}

export const mediaRepository = new MediaRepository();
