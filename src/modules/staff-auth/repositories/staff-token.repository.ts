import type { Types } from "mongoose";
import { BaseRepository, type RepositoryOptions } from "@repositories/base.repository.js";
import {
    StaffTokenModel,
    type StaffTokenDoc,
} from "@modules/staff-auth/models/staff-token.model.js";
import type { StaffTokenPurpose } from "@modules/staff-auth/constants/staff-auth.constants.js";

export class StaffTokenRepository extends BaseRepository<StaffTokenDoc> {
    constructor() {
        super(StaffTokenModel);
    }

    public findUsable(
        tokenHash: string,
        purpose: StaffTokenPurpose,
        now: Date,
        options: RepositoryOptions = {},
    ): Promise<StaffTokenDoc | null> {
        return this.findOne(
            { tokenHash, purpose, usedAt: { $exists: false }, expiresAt: { $gt: now } },
            undefined,
            options,
        );
    }

    /** Atomically consumes the token; false when it was already used. */
    public async markUsed(id: Types.ObjectId, options: RepositoryOptions = {}): Promise<boolean> {
        const { modifiedCount } = await this.updateMany(
            { _id: id, usedAt: { $exists: false } },
            { $set: { usedAt: new Date() } },
            options,
        );
        return modifiedCount === 1;
    }

    public findUnauditedExpiredInvites(now: Date, limit = 100): Promise<StaffTokenDoc[]> {
        return this.findMany(
            {
                purpose: "invite",
                expiresAt: { $lte: now },
                usedAt: { $exists: false },
                expiryAuditedAt: { $exists: false },
            },
            { sort: "expiresAt", limit },
        );
    }

    /** Claims the expiry audit for this token; false when another run already did. */
    public async markExpiryAudited(
        id: Types.ObjectId,
        options: RepositoryOptions = {},
    ): Promise<boolean> {
        const { modifiedCount } = await this.updateMany(
            { _id: id, expiryAuditedAt: { $exists: false } },
            { $set: { expiryAuditedAt: new Date() } },
            options,
        );
        return modifiedCount === 1;
    }

    public async findLatestForStaff(
        staffId: Types.ObjectId,
        purpose: StaffTokenPurpose,
    ): Promise<StaffTokenDoc | null> {
        const [latest] = await this.findMany(
            { staffId, purpose },
            { sort: "-createdAt", limit: 1 },
        );
        return latest ?? null;
    }

    public deleteForStaff(
        staffId: Types.ObjectId,
        purpose: StaffTokenPurpose,
        options: RepositoryOptions = {},
    ): Promise<number> {
        return this.deleteMany({ staffId, purpose }, options);
    }
}

export const staffTokenRepository = new StaffTokenRepository();
