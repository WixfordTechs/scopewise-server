import { describe, expect, it, vi } from "vitest";
import { makeServerJobs } from "@shared/jobs/server-jobs.js";
import { briefRetentionJob } from "@modules/brief/services/brief-retention.job.js";
import { briefService } from "@modules/brief/services/brief.service.js";

/**
 * The boot job list is asserted here so a retention/sweep job cannot be defined but forgotten in `server.ts`
 * (the exact gap that left `brief-retention` unscheduled after DS-11 approved the 12-month rule).
 */
describe("background job registration", () => {
    it("registers every approved retention and maintenance job at boot", () => {
        const jobs = makeServerJobs();
        const names = jobs.map((job) => job.name);
        expect(new Set(names).size).toBe(names.length);
        expect(names).toEqual(
            expect.arrayContaining([
                "media-cleanup",
                "file-sweep",
                "brief-retention",
                "user-erasure",
                "money-daily",
                "staff-invite-expiry",
                "outbox-delivery",
            ]),
        );
    });

    it("schedules the DS-11 brief retention sweep every six hours", () => {
        expect(briefRetentionJob.name).toBe("brief-retention");
        expect(briefRetentionJob.intervalMs).toBe(6 * 3_600_000);
        expect(makeServerJobs()).toContain(briefRetentionJob);
    });

    it("passes the scheduler abort signal through to the bounded purge", async () => {
        const spy = vi.spyOn(briefService, "purgeAbandoned").mockResolvedValue(3);
        const controller = new AbortController();
        try {
            await briefRetentionJob.run({ signal: controller.signal, attempt: 1 });
            expect(spy).toHaveBeenCalledTimes(1);
            expect(spy).toHaveBeenCalledWith(expect.any(Date), { signal: controller.signal });
        } finally {
            spy.mockRestore();
        }
    });
});
