import { Schema, model } from "mongoose";
import type { JobRunStatus } from "@shared/jobs/job.types.js";

export interface JobLeaseDoc {
    readonly _id: string;
    owner: string | null;
    nextRunAt: Date;
    lastStartedAt?: Date;
    lastFinishedAt?: Date;
    lastDurationMs?: number;
    lastStatus?: JobRunStatus;
    lastError?: string;
}

const jobLeaseSchema = new Schema<JobLeaseDoc>(
    {
        _id: { type: String, required: true },
        owner: { type: String, default: null },
        nextRunAt: { type: Date, required: true },
        lastStartedAt: Date,
        lastFinishedAt: Date,
        lastDurationMs: Number,
        lastStatus: { type: String, enum: ["success", "failure"] },
        lastError: String,
    },
    { collection: "job_leases", versionKey: false },
);

export const JobLeaseModel = model<JobLeaseDoc>("JobLease", jobLeaseSchema);
