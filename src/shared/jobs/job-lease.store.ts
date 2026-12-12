import { JobLeaseModel } from "@shared/jobs/job-lease.model.js";
import type { JobRunStatus } from "@shared/jobs/job.types.js";

const duplicate_key_code = 11_000;

export interface RunOutcome {
    readonly status: JobRunStatus;
    readonly startedAt: Date;
    readonly finishedAt: Date;
    readonly error?: string;
}

/**
 * `nextRunAt` doubles as the lease expiry: acquiring or renewing pushes it
 * forward, so a crashed owner becomes eligible again once its lease lapses.
 */
export class JobLeaseStore {
    public async acquire(name: string, owner: string, leaseMs: number): Promise<boolean> {
        const now = new Date();
        try {
            const acquired = await JobLeaseModel.findOneAndUpdate(
                { _id: name, nextRunAt: { $lte: now } },
                {
                    $set: {
                        owner,
                        nextRunAt: new Date(now.getTime() + leaseMs),
                        lastStartedAt: now,
                    },
                },
                { upsert: true, returnDocument: "after" },
            ).exec();
            return acquired.owner === owner;
        } catch (err) {
            if ((err as { code?: number }).code === duplicate_key_code) return false;
            throw err;
        }
    }

    public async renew(name: string, owner: string, leaseMs: number): Promise<boolean> {
        const result = await JobLeaseModel.updateOne(
            { _id: name, owner },
            { $set: { nextRunAt: new Date(Date.now() + leaseMs) } },
        ).exec();
        return result.matchedCount === 1;
    }

    public async release(
        name: string,
        owner: string,
        intervalMs: number,
        outcome: RunOutcome,
    ): Promise<boolean> {
        const result = await JobLeaseModel.updateOne(
            { _id: name, owner },
            {
                $set: {
                    owner: null,
                    nextRunAt: new Date(outcome.finishedAt.getTime() + intervalMs),
                    lastFinishedAt: outcome.finishedAt,
                    lastDurationMs: outcome.finishedAt.getTime() - outcome.startedAt.getTime(),
                    lastStatus: outcome.status,
                    ...(outcome.error !== undefined && { lastError: outcome.error }),
                },
                ...(outcome.error === undefined && { $unset: { lastError: "" } }),
            },
        ).exec();
        return result.matchedCount === 1;
    }
}
