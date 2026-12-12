import type { Model } from "mongoose";
import { TooManyRequestsError } from "@shared/errors/app.error.js";
import { hashToken } from "@shared/security/token.service.js";

export interface LoginAttemptDoc {
    readonly _id: string;
    failures: number;
    lastFailedAt: Date;
    expiresAt: Date;
}

export interface ThrottleConfig {
    readonly failuresBeforeDelay: number;
    readonly maxDelayMs: number;
    readonly memoryMs: number;
}

export const loginDelayMs = (failures: number, config: ThrottleConfig): number => {
    if (failures < config.failuresBeforeDelay) return 0;
    return Math.min(1_000 * 2 ** (failures - config.failuresBeforeDelay), config.maxDelayMs);
};

/**
 * Tracks failures per email hash, whether or not the account exists, so an
 * unknown email is throttled exactly like a real one. Accounts are never locked.
 */
export class LoginThrottleService {
    constructor(
        private readonly attempts: Model<LoginAttemptDoc>,
        private readonly config: ThrottleConfig,
    ) {}

    public keyFor(email: string): string {
        return hashToken(email);
    }

    public async assertAllowed(key: string, now = new Date()): Promise<void> {
        const attempt = await this.attempts.findById(key).lean().exec();
        if (!attempt) return;
        const releaseAt =
            attempt.lastFailedAt.getTime() + loginDelayMs(attempt.failures, this.config);
        if (now.getTime() < releaseAt) {
            throw new TooManyRequestsError("Too many attempts. Try again shortly.");
        }
    }

    public async recordFailure(key: string, now = new Date()): Promise<void> {
        await this.attempts
            .updateOne(
                { _id: key },
                {
                    $inc: { failures: 1 },
                    $set: {
                        lastFailedAt: now,
                        expiresAt: new Date(now.getTime() + this.config.memoryMs),
                    },
                },
                { upsert: true },
            )
            .exec();
    }

    public async reset(key: string): Promise<void> {
        await this.attempts.deleteOne({ _id: key }).exec();
    }
}
