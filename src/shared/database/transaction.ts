import mongoose, { type ClientSession } from "mongoose";

export type TransactionWork<T> = (session: ClientSession) => Promise<T>;

/**
 * Runs `work` in a transaction: commits on resolve, aborts on throw.
 * The driver retries transient failures, so `work` may run more than once and
 * must not cause side effects outside the database.
 */
export const withTransaction = <T>(work: TransactionWork<T>): Promise<T> =>
    mongoose.connection.transaction(work, {
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority" },
    });
