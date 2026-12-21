import type { JobDefinition } from "@shared/jobs/job.types.js";
import { briefRetentionJob } from "@modules/brief/services/brief-retention.job.js";
import { fileSweepJob } from "@modules/media/services/file.service.js";
import { mediaCleanupJob } from "@modules/media/services/media-cleanup.service.js";
import { moneyDailyJob } from "@modules/money/services/money.job.js";
import { staffInviteExpiryJob } from "@modules/staff-auth/services/staff-invite-expiry.job.js";
import { userErasureJob } from "@modules/user-auth/services/user-erasure.job.js";
import { makeOutboxJob } from "@shared/outbox/outbox.worker.js";

/**
 * The complete background-job set the server registers at boot. Kept in one place so the boot list can be
 * asserted by tests without starting the HTTP server; `server.ts` registers each one on `jobScheduler`.
 */
export const makeServerJobs = (): readonly JobDefinition[] => [
    mediaCleanupJob,
    fileSweepJob,
    briefRetentionJob,
    userErasureJob,
    moneyDailyJob,
    staffInviteExpiryJob,
    makeOutboxJob(),
];
