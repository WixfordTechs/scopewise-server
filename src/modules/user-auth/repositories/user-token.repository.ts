import type { Types } from "mongoose";
import { BaseRepository, type RepositoryOptions } from "@repositories/base.repository.js";
import {
    UserTokenModel,
    type UserTokenDoc,
    type UserTokenPurpose,
} from "@modules/user-auth/models/user-token.model.js";

export class UserTokenRepository extends BaseRepository<UserTokenDoc> {
    constructor() {
        super(UserTokenModel);
    }

    public findUsable(
        tokenHash: string,
        purpose: UserTokenPurpose,
        now: Date,
    ): Promise<UserTokenDoc | null> {
        return this.findOne({
            tokenHash,
            purpose,
            usedAt: { $exists: false },
            expiresAt: { $gt: now },
        });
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

    public async findLatestForUser(
        userId: Types.ObjectId,
        purpose: UserTokenPurpose,
    ): Promise<UserTokenDoc | null> {
        const [latest] = await this.findMany({ userId, purpose }, { sort: "-createdAt", limit: 1 });
        return latest ?? null;
    }

    public deleteForUser(
        userId: Types.ObjectId,
        purpose: UserTokenPurpose,
        options: RepositoryOptions = {},
    ): Promise<number> {
        return this.deleteMany({ userId, purpose }, options);
    }
}

export const userTokenRepository = new UserTokenRepository();
