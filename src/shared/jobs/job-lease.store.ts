import { JobLeaseModel } from "@shared/jobs/job-lease.model.js";
import type { JobRunStatus } from "@shared/jobs/job.types.js";

const duplicate_key_code = 11_000;

export interface RunOutcome {
    readonly status: JobRunStatus;
    readonly startedAt: Date;
    readonly finishedAt: Date;
    readonly error?: string;
}

export interface LeaseAcquisition {
    readonly acquired: boolean;
    /**
     * True when a *stale* lease (previous owner still recorded but its expiry
     * had passed) was taken over. False for normal acquisition, contention,
     * or when the previous run released the lease cleanly.
     */
    readonly recovered: boolean;
}

/**
 * `nextRunAt` doubles as the lease expiry: acquiring or renewing pushes it
 * forward, so a crashed owner becomes eligible again once its lease lapses.
 */
export class JobLeaseStore {
    /** Boolean convenience wrapper; see {@link tryAcquire} for recovery detail. */
    public async acquire(name: string, owner: string, leaseMs: number): Promise<boolean> {
        return (await this.tryAcquire(name, owner, leaseMs)).acquired;
    }

    /**
     * Attempts to take the lease and reports whether it was a stale takeover.
     *
     * `returnDocument: "before"` yields the previous state in the same round
     * trip: a non-null previous owner whose expiry had already passed means a
     * crashed/timed-out owner, i.e. a recovered lease. Lease semantics
     * (expiry, upsert, duplicate-key contention) are unchanged.
     */
    public async tryAcquire(
        name: string,
        owner: string,
        leaseMs: number,
    ): Promise<LeaseAcquisition> {
        const now = new Date();
        try {
            const previous = await JobLeaseModel.findOneAndUpdate(
                { _id: name, nextRunAt: { $lte: now } },
                {
                    $set: {
                        owner,
                        nextRunAt: new Date(now.getTime() + leaseMs),
                        lastStartedAt: now,
                    },
                },
                { upsert: true, returnDocument: "before" },
            ).exec();

            // A fresh upsert returns no previous document (normal first run).
            // A matched update returns the old doc; ownership is ours either way.
            const previousOwner = previous?.owner ?? null;
            const recovered =
                previous !== null && previousOwner !== null && previousOwner !== owner;
            return { acquired: true, recovered };
        } catch (err) {
            if ((err as { code?: number }).code === duplicate_key_code) {
                return { acquired: false, recovered: false };
            }
            throw err;
        }
    }

    /**
     * Renews only a live lease still owned by this process. A lease whose expiry already passed is not
     * revived (another process may be about to take it or already took it), so the caller treats `false` as a
     * lost lease and aborts the run instead of continuing without a valid lease.
     */
    public async renew(name: string, owner: string, leaseMs: number): Promise<boolean> {
        const now = new Date();
        const result = await JobLeaseModel.updateOne(
            { _id: name, owner, nextRunAt: { $gt: now } },
            { $set: { nextRunAt: new Date(now.getTime() + leaseMs) } },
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
