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

    public deleteForStaff(
        staffId: Types.ObjectId,
        purpose: StaffTokenPurpose,
        options: RepositoryOptions = {},
    ): Promise<number> {
        return this.deleteMany({ staffId, purpose }, options);
    }
}

export const staffTokenRepository = new StaffTokenRepository();
