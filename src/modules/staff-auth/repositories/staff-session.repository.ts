import type { Types } from "mongoose";
import { BaseRepository, type RepositoryOptions } from "@repositories/base.repository.js";
import {
    StaffSessionModel,
    type StaffSessionDoc,
} from "@modules/staff-auth/models/staff-session.model.js";

export class StaffSessionRepository extends BaseRepository<StaffSessionDoc> {
    constructor() {
        super(StaffSessionModel);
    }

    public findByTokenHash(tokenHash: string): Promise<StaffSessionDoc | null> {
        return this.findOne({ tokenHash });
    }

    public listActiveForStaff(
        staffId: Types.ObjectId,
        now: Date,
        options: RepositoryOptions = {},
    ): Promise<StaffSessionDoc[]> {
        return this.findMany(
            { staffId, revokedAt: { $exists: false }, expiresAt: { $gt: now } },
            { sort: "-lastSeenAt", ...options },
        );
    }

    public listActive(now: Date, limit = 200): Promise<StaffSessionDoc[]> {
        return this.findMany(
            { revokedAt: { $exists: false }, expiresAt: { $gt: now } },
            { sort: "-lastSeenAt", limit },
        );
    }

    public async latestActivityByStaff(): Promise<Map<string, Date>> {
        const rows = await StaffSessionModel.aggregate<{ _id: Types.ObjectId; lastSeenAt: Date }>([
            { $group: { _id: "$staffId", lastSeenAt: { $max: "$lastSeenAt" } } },
        ]).exec();
        return new Map(rows.map((row) => [row._id.toString(), row.lastSeenAt]));
    }

    public revokeById(
        id: Types.ObjectId,
        reason: string,
        options: RepositoryOptions = {},
    ): Promise<StaffSessionDoc | null> {
        return this.updateById(
            id,
            { $set: { revokedAt: new Date(), revokeReason: reason } },
            { ...(options.session && { session: options.session }) },
        );
    }

    public async revokeAllForStaff(
        staffId: Types.ObjectId,
        reason: string,
        options: RepositoryOptions = {},
    ): Promise<number> {
        const { modifiedCount } = await this.updateMany(
            { staffId, revokedAt: { $exists: false } },
            { $set: { revokedAt: new Date(), revokeReason: reason } },
            options,
        );
        return modifiedCount;
    }
}

export const staffSessionRepository = new StaffSessionRepository();
