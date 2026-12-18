import type { JobDefinition } from "@shared/jobs/job.types.js";
import { logger } from "@utils/logger.js";
import { briefService } from "@modules/brief/services/brief.service.js";

/**
 * DS-11's 12-month rule for briefs (M9-T06): delete abandoned drafts whose purge date has passed.
 *
 * Submitted briefs never match — their purge date is cleared on submit — so the sweep cannot remove the record
 * of what was agreed. Scheduling belongs to the retention surface (M16); this is the definition it will run.
 */
export const briefRetentionJob: JobDefinition = {
    name: "brief-retention",
    intervalMs: 6 * 3_600_000,
    run: async () => {
        const purged = await briefService.purgeAbandoned(new Date());
        if (purged > 0) logger.info({ purged }, "abandoned brief drafts deleted");
    },
};
