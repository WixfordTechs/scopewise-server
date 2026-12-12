import { TooManyRequestsError } from "@shared/errors/app.error.js";
import {
    login_attempt_memory_ms,
    login_failures_before_delay,
    login_max_delay_ms,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { hashToken } from "@modules/staff-auth/services/token.service.js";

export const loginDelayMs = (failures: number): number => {
    if (failures < login_failures_before_delay) return 0;
    return Math.min(1_000 * 2 ** (failures - login_failures_before_delay), login_max_delay_ms);
};

/**
 * Tracks failures per email hash, whether or not the account exists, so an
 * unknown email is throttled exactly like a real one. Accounts are never locked.
 */
export class LoginThrottleService {
    public keyFor(email: string): string {
        return hashToken(email);
    }

    public async assertAllowed(key: string, now = new Date()): Promise<void> {
        const attempt = await StaffLoginAttemptModel.findById(key).lean().exec();
        if (!attempt) return;
        const releaseAt = attempt.lastFailedAt.getTime() + loginDelayMs(attempt.failures);
        if (now.getTime() < releaseAt) {
            throw new TooManyRequestsError("Too many attempts. Try again shortly.");
        }
    }

    public async recordFailure(key: string, now = new Date()): Promise<void> {
        await StaffLoginAttemptModel.updateOne(
            { _id: key },
            {
                $inc: { failures: 1 },
                $set: {
                    lastFailedAt: now,
                    expiresAt: new Date(now.getTime() + login_attempt_memory_ms),
                },
            },
            { upsert: true },
        ).exec();
    }

    public async reset(key: string): Promise<void> {
        await StaffLoginAttemptModel.deleteOne({ _id: key }).exec();
    }
}

export const loginThrottle = new LoginThrottleService();
