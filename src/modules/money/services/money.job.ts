import { logger } from "@utils/logger.js";
import type { JobDefinition } from "@shared/jobs/job.types.js";
import { job_hour_dhaka } from "@modules/money/money.constants.js";
import { MoneyLockModel } from "@modules/money/models/money-lock.model.js";
import { moneyService } from "@modules/money/services/money.service.js";
import { reconciliationService } from "@modules/money/services/reconciliation.service.js";

/** Whether the daily 06:00 Asia/Dhaka work is due and not yet done today. Pure so it can be tested. */
export const dailyKey = (now: Date): string | null => {
    const dhaka = new Date(now.getTime() + 6 * 3_600_000);
    return dhaka.getUTCHours() >= job_hour_dhaka ? dhaka.toISOString().slice(0, 10) : null;
};

export const runMoneyDaily = async (
    now: Date,
): Promise<{ released: number; reminded: number; reconciliation: string } | null> => {
    const key = dailyKey(now);
    if (!key) return null;
    // One row per day: the first run claims it, a second run the same day finds it and stops.
    const claim = await MoneyLockModel.updateOne(
        { key: `daily:${key}` },
        { $setOnInsert: { n: 1 } },
        { upsert: true },
    ).exec();
    if (claim.upsertedCount === 0) return null;
    const result = await moneyService.runAutoRelease(now);
    const reconciliation = await reconciliationService.runDaily(now);
    // Marked done only after the work finished, so a failure is retried on the next hourly tick. Every step is
    // idempotent (guarded updates, ledger keys, one reconciliation per day), so a rare double run changes nothing.
    await MoneyLockModel.updateOne(
        { key: `daily:${key}` },
        { $setOnInsert: { n: 1 } },
        { upsert: true },
    ).exec();
    return { ...result, reconciliation };
};

export const moneyDailyJob: JobDefinition = {
    name: "money-daily",
    intervalMs: 3_600_000,
    run: async () => {
        const out = await runMoneyDaily(new Date());
        if (out) logger.info(out, "daily money run finished");
    },
};
