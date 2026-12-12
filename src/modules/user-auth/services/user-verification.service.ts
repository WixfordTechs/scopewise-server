import { randomInt } from "node:crypto";
import type { ClientSession, Types } from "mongoose";
import { hashToken } from "@shared/security/token.service.js";
import {
    verification_code_length,
    verification_code_ttl_ms,
    verification_max_attempts,
    verification_max_sends_per_window,
    verification_resend_cooldown_ms,
    verification_window_ms,
} from "@modules/user-auth/constants/user-auth.constants.js";
import { UserVerificationCodeModel } from "@modules/user-auth/models/user-verification-code.model.js";

const hashCode = (userId: Types.ObjectId, code: string): string =>
    hashToken(`${userId.toString()}:${code}`);

const newCode = (): string =>
    String(randomInt(0, 10 ** verification_code_length)).padStart(verification_code_length, "0");

export class UserVerificationService {
    /**
     * Stores a fresh code and returns it, or `null` when the 30 second cooldown or the
     * hourly cap says to stay quiet. A new code clears the failed-attempt lock.
     */
    public async issue(
        userId: Types.ObjectId,
        now = new Date(),
        options: { session?: ClientSession } = {},
    ): Promise<string | null> {
        const session = options.session ?? null;
        const current = await UserVerificationCodeModel.findById(userId).session(session).exec();

        const windowOpen =
            current && now.getTime() - current.windowStartedAt.getTime() < verification_window_ms;
        if (
            current &&
            now.getTime() - current.lastSentAt.getTime() < verification_resend_cooldown_ms
        ) {
            return null;
        }
        if (windowOpen && current.sentInWindow >= verification_max_sends_per_window) return null;

        const code = newCode();
        const startsNewWindow = !current || !windowOpen;
        await UserVerificationCodeModel.updateOne(
            { _id: userId },
            {
                $set: {
                    codeHash: hashCode(userId, code),
                    codeExpiresAt: new Date(now.getTime() + verification_code_ttl_ms),
                    failedAttempts: 0,
                    lastSentAt: now,
                    windowStartedAt: startsNewWindow ? now : current.windowStartedAt,
                    sentInWindow: startsNewWindow ? 1 : current.sentInWindow + 1,
                    purgeAt: new Date(now.getTime() + verification_window_ms),
                },
            },
            { upsert: true, ...(options.session && { session: options.session }) },
        ).exec();
        return code;
    }

    /** Atomically spends the code when it is right, unexpired and not locked. */
    public async consume(
        userId: Types.ObjectId,
        code: string,
        now = new Date(),
        options: { session?: ClientSession } = {},
    ): Promise<boolean> {
        const spent = await UserVerificationCodeModel.findOneAndDelete(
            {
                _id: userId,
                codeHash: hashCode(userId, code),
                codeExpiresAt: { $gt: now },
                failedAttempts: { $lt: verification_max_attempts },
            },
            { session: options.session ?? null },
        ).exec();
        return spent !== null;
    }

    public async recordFailure(userId: Types.ObjectId): Promise<void> {
        await UserVerificationCodeModel.updateOne(
            { _id: userId },
            { $inc: { failedAttempts: 1 } },
        ).exec();
    }
}

export const userVerificationService = new UserVerificationService();
