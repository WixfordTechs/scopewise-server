import type { JobDefinition } from "@shared/jobs/job.types.js";
import { logger } from "@utils/logger.js";
import { briefService } from "@modules/brief/services/brief.service.js";

/**
 * DS-11's 12-month rule for briefs (M9-T06): delete abandoned drafts whose purge date has passed.
 *
 * Submitted briefs never match — their purge date is cleared on submit — so the sweep cannot remove the record
 * of what was agreed. Registered with the scheduler in `server-jobs.ts`; each run is batched and honours the
 * scheduler's abort signal.
 */
export const briefRetentionJob: JobDefinition = {
    name: "brief-retention",
    intervalMs: 6 * 3_600_000,
    run: async ({ signal }) => {
        const purged = await briefService.purgeAbandoned(new Date(), { signal });
        if (purged > 0) logger.info({ purged }, "abandoned brief drafts deleted");
    },
};
