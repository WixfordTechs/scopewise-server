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
