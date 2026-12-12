import type { Types } from "mongoose";
import { BaseRepository, type RepositoryOptions } from "@repositories/base.repository.js";
import {
    StaffTwoFactorChallengeModel,
    type StaffTwoFactorChallengeDoc,
} from "@modules/staff-auth/models/staff-two-factor-challenge.model.js";

export class StaffTwoFactorChallengeRepository extends BaseRepository<StaffTwoFactorChallengeDoc> {
    constructor() {
        super(StaffTwoFactorChallengeModel);
    }

    /** Looks a challenge up without spending an attempt. */
    public findActive(tokenHash: string, now: Date): Promise<StaffTwoFactorChallengeDoc | null> {
        return StaffTwoFactorChallengeModel.findOne({ tokenHash, expiresAt: { $gt: now } })
            .select("+pendingSecret")
            .exec();
    }

    /** Spends one attempt and returns the challenge, or null when unknown, expired or out of attempts. */
    public takeAttempt(tokenHash: string, now: Date): Promise<StaffTwoFactorChallengeDoc | null> {
        return StaffTwoFactorChallengeModel.findOneAndUpdate(
            { tokenHash, expiresAt: { $gt: now }, attemptsLeft: { $gt: 0 } },
            { $inc: { attemptsLeft: -1 } },
            { returnDocument: "after" },
        )
            .select("+pendingSecret")
            .exec();
    }

    public deleteForStaff(
        staffId: Types.ObjectId,
        options: RepositoryOptions = {},
    ): Promise<number> {
        return this.deleteMany({ staffId }, options);
    }
}

export const staffTwoFactorChallengeRepository = new StaffTwoFactorChallengeRepository();
