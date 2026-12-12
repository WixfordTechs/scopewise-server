import type { JobDefinition } from "@shared/jobs/job.types.js";
import { logger } from "@utils/logger.js";
import { userDataService } from "@modules/user-auth/services/user-data.service.js";

/** Erases accounts whose 14-day deletion period has ended (DS-03). */
export const userErasureJob: JobDefinition = {
    name: "user-erasure",
    intervalMs: 3_600_000,
    run: async ({ signal }) => {
        const erased = await userDataService.erasePending(new Date(), signal);
        if (erased > 0) logger.info({ erased }, "customer accounts erased");
    },
};
