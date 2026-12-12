import type { Types } from "mongoose";
import { BaseRepository, type RepositoryOptions } from "@repositories/base.repository.js";
import {
    UserSessionModel,
    type UserSessionDoc,
} from "@modules/user-auth/models/user-session.model.js";

export class UserSessionRepository extends BaseRepository<UserSessionDoc> {
    constructor() {
        super(UserSessionModel);
    }

    public findByTokenHash(tokenHash: string): Promise<UserSessionDoc | null> {
        return this.findOne({ tokenHash });
    }

    public listActiveForUser(userId: Types.ObjectId, now: Date): Promise<UserSessionDoc[]> {
        return this.findMany(
            { userId, revokedAt: { $exists: false }, expiresAt: { $gt: now } },
            { sort: "-lastSeenAt" },
        );
    }

    public revokeById(
        id: Types.ObjectId,
        reason: string,
        options: RepositoryOptions = {},
    ): Promise<UserSessionDoc | null> {
        return this.updateById(
            id,
            { $set: { revokedAt: new Date(), revokeReason: reason } },
            { ...(options.session && { session: options.session }) },
        );
    }

    /** `exceptId` keeps the caller's own session alive (password change). */
    public async revokeAllForUser(
        userId: Types.ObjectId,
        reason: string,
        options: RepositoryOptions & { readonly exceptId?: Types.ObjectId } = {},
    ): Promise<number> {
        const { exceptId, ...rest } = options;
        const { modifiedCount } = await this.updateMany(
            {
                userId,
                revokedAt: { $exists: false },
                ...(exceptId && { _id: { $ne: exceptId } }),
            },
            { $set: { revokedAt: new Date(), revokeReason: reason } },
            rest,
        );
        return modifiedCount;
    }
}

export const userSessionRepository = new UserSessionRepository();
