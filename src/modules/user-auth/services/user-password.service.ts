import { Types } from "mongoose";
import { withTransaction } from "@shared/database/transaction.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    BadRequestError,
    ErrorCode,
    ForbiddenError,
    UnauthorizedError,
} from "@shared/errors/app.error.js";
import type { LoginThrottleService } from "@shared/security/login-throttle.service.js";
import { hashPassword, verifyPassword } from "@shared/security/password.service.js";
import { hashToken, issueToken } from "@shared/security/token.service.js";
import {
    password_reset_cooldown_ms,
    password_reset_ttl_ms,
} from "@modules/user-auth/constants/user-auth.constants.js";
import {
    userRepository,
    type UserRepository,
} from "@modules/user-auth/repositories/user.repository.js";
import {
    userTokenRepository,
    type UserTokenRepository,
} from "@modules/user-auth/repositories/user-token.repository.js";
import { userLoginThrottle } from "@modules/user-auth/services/user-login-throttle.js";
import {
    userMailService,
    type UserMailService,
} from "@modules/user-auth/services/user-mail.service.js";
import {
    defaultMailHandlerDeps,
    mail_event_types,
    sealMailSecret,
} from "@modules/notifications/mail-handlers.js";
import { outboxService, type OutboxService } from "@shared/outbox/outbox.service.js";
import {
    userSessionService,
    type UserSessionService,
} from "@modules/user-auth/services/user-session.service.js";
import type { AuthenticatedUser } from "@modules/user-auth/types/user-auth.types.js";

const invalidToken = (): BadRequestError =>
    new BadRequestError("This link is invalid or has expired.", { code: ErrorCode.INVALID_TOKEN });

export class UserPasswordService {
    constructor(
        private readonly users: UserRepository = userRepository,
        private readonly tokens: UserTokenRepository = userTokenRepository,
        private readonly sessions: UserSessionService = userSessionService,
        private readonly mail: UserMailService = userMailService,
        private readonly throttle: LoginThrottleService = userLoginThrottle,
        private readonly audit: AuditService = auditService,
        private readonly outbox: OutboxService = outboxService,
    ) {}

    /**
     * Always resolves the same way. Also serves accounts created with Google that have
     * no password yet: the link lets them set one (UA-14).
     */
    public async requestReset(email: string, now = new Date()): Promise<void> {
        const user = await this.users.findByEmail(email);
        if (user?.status !== "active") return;

        const latest = await this.tokens.findLatestForUser(user._id, "password_reset");
        if (latest && now.getTime() - latest.createdAt.getTime() < password_reset_cooldown_ms) {
            return;
        }

        const { token, tokenHash } = issueToken();
        await withTransaction(async (session) => {
            await this.tokens.deleteForUser(user._id, "password_reset", { session });
            await this.tokens.create(
                {
                    userId: user._id,
                    purpose: "password_reset",
                    tokenHash,
                    expiresAt: new Date(now.getTime() + password_reset_ttl_ms),
                },
                { session },
            );
            await this.audit.record(
                {
                    event: "user.password_reset_requested",
                    targetType: "user",
                    targetId: user._id,
                },
                { session },
            );
            await this.outbox.enqueue(
                {
                    aggregateType: "user",
                    aggregateId: user._id.toString(),
                    type: mail_event_types.userPasswordReset,
                    payload: {
                        userId: user._id.toString(),
                        sealedToken: sealMailSecret(token, defaultMailHandlerDeps().sealingKey),
                    },
                    dedupeKey: `user:${user._id.toString()}:password-reset:${now.toISOString()}`,
                },
                { session },
            );
        });
    }

    public async reset(input: {
        readonly token: string;
        readonly password: string;
    }): Promise<void> {
        const token = await this.tokens.findUsable(
            hashToken(input.token),
            "password_reset",
            new Date(),
        );
        const user = token ? await this.users.findById(token.userId) : null;
        if (!token || user?.status !== "active") throw invalidToken();

        const passwordHash = await hashPassword(input.password);
        await withTransaction(async (session) => {
            if (!(await this.tokens.markUsed(token._id, { session }))) throw invalidToken();

            const { modifiedCount } = await this.users.updateMany(
                { _id: user._id, status: "active" },
                { $set: { passwordHash, passwordChangedAt: new Date() } },
                { session },
            );
            if (modifiedCount !== 1) throw invalidToken();

            const revokedSessions = await this.sessions.revokeAllForUser(
                user._id,
                "password_reset",
                {
                    session,
                },
            );
            await this.audit.record(
                {
                    event: "user.password_reset_completed",
                    actorId: user._id,
                    targetType: "user",
                    targetId: user._id,
                    metadata: { revokedSessions },
                },
                { session },
            );
        });
        await this.throttle.reset(this.throttle.keyFor(user.email));
    }

    /** Needs the current password; every other device is signed out. */
    public async change(
        actor: AuthenticatedUser,
        input: { readonly currentPassword: string; readonly newPassword: string },
    ): Promise<void> {
        const user = await this.users.findByEmailWithPassword(actor.email);
        if (!user?.passwordHash) {
            throw new ForbiddenError(
                "This account has no password yet. Use Forgot password to set one.",
            );
        }
        if (!(await verifyPassword(user.passwordHash, input.currentPassword))) {
            throw new UnauthorizedError("The current password is incorrect.", {
                code: ErrorCode.INVALID_CREDENTIALS,
            });
        }

        const passwordHash = await hashPassword(input.newPassword);
        await withTransaction(async (session) => {
            await this.users.updateById(
                user._id,
                { $set: { passwordHash, passwordChangedAt: new Date() } },
                { session },
            );
            const revokedSessions = await this.sessions.revokeAllForUser(
                user._id,
                "password_changed",
                {
                    session,
                    exceptId: new Types.ObjectId(actor.sessionId),
                },
            );
            await this.audit.record(
                {
                    event: "user.password_changed",
                    actorId: user._id,
                    targetType: "user",
                    targetId: user._id,
                    metadata: { revokedSessions },
                },
                { session },
            );
        });
    }
}

export const userPasswordService = new UserPasswordService();
