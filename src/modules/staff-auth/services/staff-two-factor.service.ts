import { createHash, randomBytes } from "node:crypto";
import type { ClientSession, Types } from "mongoose";
import { env } from "@config/env.js";
import { withTransaction } from "@shared/database/transaction.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ErrorCode, UnauthorizedError } from "@shared/errors/app.error.js";
import { logger } from "@utils/logger.js";
import { hashToken, issueToken } from "@shared/security/token.service.js";
import { seal, unseal } from "@shared/security/secret-box.js";
import { generateTotpSecret, otpauthUrl, verifyTotp } from "@shared/security/totp.js";
import {
    recovery_code_count,
    two_factor_enroll_challenge_ttl_ms,
    two_factor_issuer,
    two_factor_max_attempts,
    two_factor_verify_challenge_ttl_ms,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import type { StaffDoc } from "@modules/staff-auth/models/staff.model.js";
import type { TwoFactorChallengeKind } from "@modules/staff-auth/models/staff-two-factor-challenge.model.js";
import {
    staffRepository,
    type StaffRepository,
} from "@modules/staff-auth/repositories/staff.repository.js";
import {
    staffTwoFactorChallengeRepository,
    type StaffTwoFactorChallengeRepository,
} from "@modules/staff-auth/repositories/staff-two-factor-challenge.repository.js";
import {
    staffSessionService,
    type StaffSessionService,
} from "@modules/staff-auth/services/staff-session.service.js";
import type { StaffClientInfo } from "@modules/staff-auth/types/staff-auth.types.js";

export interface TwoFactorSignIn {
    readonly token: string;
    readonly sessionExpiresAt: Date;
    readonly staff: StaffDoc;
    /** Plain recovery codes, present only on the response that enrols 2FA. */
    readonly recoveryCodes?: readonly string[];
}

export interface PendingChallenge {
    readonly mode: TwoFactorChallengeKind;
    readonly challengeToken: string;
}

const dev_key = "scopewise-development-two-factor-key-not-for-production";
const recovery_alphabet = "abcdefghijklmnopqrstuvwxyz234567";

const sealingKey = (): string => env.STAFF_2FA_ENCRYPTION_KEY ?? dev_key;

const rejected = (): UnauthorizedError =>
    new UnauthorizedError("That code is not valid. Check it and try again.", {
        code: ErrorCode.INVALID_TOKEN,
    });

const expired = (): UnauthorizedError =>
    new UnauthorizedError("This sign-in expired. Enter your password again.", {
        code: ErrorCode.INVALID_TOKEN,
    });

const newRecoveryCode = (): string => {
    const bytes = randomBytes(10);
    const raw = Array.from(bytes, (byte) => recovery_alphabet[byte % 32]).join("");
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
};

const normalizeRecovery = (code: string): string => code.toLowerCase().replace(/[\s-]/g, "");
const hashRecovery = (code: string): string =>
    createHash("sha256").update(normalizeRecovery(code)).digest("hex");

export class StaffTwoFactorService {
    constructor(
        private readonly staff: StaffRepository = staffRepository,
        private readonly challenges: StaffTwoFactorChallengeRepository = staffTwoFactorChallengeRepository,
        private readonly sessions: StaffSessionService = staffSessionService,
        private readonly audit: AuditService = auditService,
        private readonly required: () => boolean = () => env.STAFF_2FA_REQUIRED ?? env.isProduction,
    ) {}

    /** What a correct password must still be followed by. */
    public modeFor(staff: Pick<StaffDoc, "twoFactorEnabled">): TwoFactorChallengeKind | null {
        if (staff.twoFactorEnabled) return "verify";
        return this.required() ? "enroll" : null;
    }

    public async issue(
        staff: Pick<StaffDoc, "_id">,
        mode: TwoFactorChallengeKind,
        now = new Date(),
    ): Promise<PendingChallenge> {
        await this.challenges.deleteForStaff(staff._id);
        const { token, tokenHash } = issueToken();
        const ttl =
            mode === "verify"
                ? two_factor_verify_challenge_ttl_ms
                : two_factor_enroll_challenge_ttl_ms;
        await this.challenges.create({
            staffId: staff._id,
            kind: mode,
            tokenHash,
            attemptsLeft: two_factor_max_attempts,
            expiresAt: new Date(now.getTime() + ttl),
        });
        return { mode, challengeToken: token };
    }

    /** Creates, or repeats, the secret the person adds to their authenticator app. */
    public async startEnrollment(
        challengeToken: string,
    ): Promise<{ secret: string; otpauthUrl: string }> {
        const tokenHash = hashToken(challengeToken);
        const challenge = await this.challenges.findActive(tokenHash, new Date());
        if (challenge?.kind !== "enroll" || challenge.attemptsLeft <= 0) throw expired();
        const staff = await this.activeStaff(challenge.staffId);

        const secret = challenge.pendingSecret
            ? unseal(challenge.pendingSecret, sealingKey())
            : generateTotpSecret();
        if (!challenge.pendingSecret) {
            await this.challenges.updateMany(
                { _id: challenge._id },
                { $set: { pendingSecret: seal(secret, sealingKey()) } },
            );
        }
        return {
            secret,
            otpauthUrl: otpauthUrl({
                secret,
                account: staff.email,
                issuer: two_factor_issuer,
            }),
        };
    }

    public async confirmEnrollment(
        input: { readonly challengeToken: string; readonly code: string },
        client: StaffClientInfo,
    ): Promise<TwoFactorSignIn> {
        const now = new Date();
        const challenge = await this.challenges.takeAttempt(hashToken(input.challengeToken), now);
        if (challenge?.kind !== "enroll" || !challenge.pendingSecret) throw expired();
        const staff = await this.activeStaff(challenge.staffId);

        const secret = unseal(challenge.pendingSecret, sealingKey());
        const step = verifyTotp(secret, input.code.trim(), now);
        if (step === null) throw await this.failed(staff, challenge.attemptsLeft, "wrong_code");

        const recoveryCodes = Array.from({ length: recovery_code_count }, newRecoveryCode);
        const session = await withTransaction(async (txn) => {
            const { modifiedCount } = await this.staff.updateMany(
                { _id: staff._id, twoFactorEnabled: false },
                {
                    $set: {
                        twoFactorEnabled: true,
                        twoFactorSecret: challenge.pendingSecret!,
                        twoFactorLastStep: step,
                        twoFactorRecoveryHashes: recoveryCodes.map(hashRecovery),
                        lastLoginAt: now,
                    },
                },
                { session: txn },
            );
            if (modifiedCount !== 1) throw expired();
            await this.challenges.deleteForStaff(staff._id, { session: txn });
            const created = await this.sessions.create(staff, client, now, { session: txn });
            await this.audit.record(
                {
                    event: "staff.two_factor_enabled",
                    actorId: staff._id,
                    targetType: "staff",
                    targetId: staff._id,
                },
                { session: txn },
            );
            await this.recordSignIn(staff._id, created.id, "totp", txn);
            return created;
        });

        return {
            token: session.token,
            sessionExpiresAt: session.expiresAt,
            staff,
            recoveryCodes,
        };
    }

    /** Accepts an authenticator code or a recovery code. */
    public async verify(
        input: { readonly challengeToken: string; readonly code: string },
        client: StaffClientInfo,
    ): Promise<TwoFactorSignIn> {
        const now = new Date();
        const challenge = await this.challenges.takeAttempt(hashToken(input.challengeToken), now);
        if (challenge?.kind !== "verify") throw expired();
        const staff = await this.activeStaff(
            challenge.staffId,
            "+twoFactorSecret +twoFactorLastStep",
        );
        if (!staff.twoFactorSecret) throw expired();

        const code = input.code.trim();
        const isTotp = /^\d{6}$/.test(code);
        const step = isTotp
            ? verifyTotp(
                  unseal(staff.twoFactorSecret, sealingKey()),
                  code,
                  now,
                  staff.twoFactorLastStep ?? -1,
              )
            : null;
        if (isTotp && step === null)
            throw await this.failed(staff, challenge.attemptsLeft, "wrong_code");

        const session = await withTransaction(async (txn) => {
            let remaining: number | undefined;
            if (isTotp) {
                const { modifiedCount } = await this.staff.updateMany(
                    {
                        _id: staff._id,
                        $or: [
                            { twoFactorLastStep: { $exists: false } },
                            { twoFactorLastStep: { $lt: step! } },
                        ],
                    },
                    { $set: { twoFactorLastStep: step!, lastLoginAt: now } },
                    { session: txn },
                );
                if (modifiedCount !== 1) throw rejected();
            } else {
                const hash = hashRecovery(code);
                const { modifiedCount } = await this.staff.updateMany(
                    { _id: staff._id, twoFactorRecoveryHashes: hash },
                    { $pull: { twoFactorRecoveryHashes: hash }, $set: { lastLoginAt: now } },
                    { session: txn },
                );
                if (modifiedCount !== 1) throw rejected();
                remaining = (staff.twoFactorRecoveryHashes?.length ?? 1) - 1;
            }
            await this.challenges.deleteForStaff(staff._id, { session: txn });
            const created = await this.sessions.create(staff, client, now, { session: txn });
            if (remaining !== undefined) {
                await this.audit.record(
                    {
                        event: "staff.two_factor_recovery_used",
                        actorId: staff._id,
                        targetType: "staff",
                        targetId: staff._id,
                        metadata: { remaining },
                    },
                    { session: txn },
                );
            }
            await this.recordSignIn(staff._id, created.id, isTotp ? "totp" : "recovery_code", txn);
            return created;
        }).catch(async (error: unknown) => {
            if (error instanceof UnauthorizedError) {
                throw await this.failed(staff, challenge.attemptsLeft, "wrong_code");
            }
            throw error;
        });

        return { token: session.token, sessionExpiresAt: session.expiresAt, staff };
    }

    private recordSignIn(
        staffId: Types.ObjectId,
        sessionId: string,
        method: "totp" | "recovery_code",
        session: ClientSession,
    ): Promise<unknown> {
        return this.audit.record(
            {
                event: "staff.login_succeeded",
                actorId: staffId,
                targetType: "staff",
                targetId: staffId,
                metadata: { sessionId, method },
            },
            { session },
        );
    }

    private async activeStaff(id: Types.ObjectId, select?: string): Promise<StaffDoc> {
        const staff = await this.staff.findById(
            id.toString(),
            [select, "+twoFactorRecoveryHashes"].filter(Boolean).join(" "),
        );
        if (staff?.status !== "active") throw expired();
        return staff;
    }

    private async failed(
        staff: StaffDoc,
        attemptsLeft: number,
        reason: "wrong_code",
    ): Promise<UnauthorizedError> {
        await this.recordFailure(staff, reason);
        if (attemptsLeft <= 0) await this.challenges.deleteForStaff(staff._id);
        return rejected();
    }

    /** A failed code changes no state, so an audit outage must not turn a 401 into a 500. */
    private async recordFailure(staff: StaffDoc, reason: string): Promise<void> {
        try {
            await this.audit.record({
                event: "staff.two_factor_failed",
                actorId: staff._id,
                targetType: "staff",
                targetId: staff._id,
                metadata: { reason },
            });
        } catch (err) {
            logger.error({ err }, "failed to write two_factor_failed audit event");
        }
    }
}

export const staffTwoFactorService = new StaffTwoFactorService();
