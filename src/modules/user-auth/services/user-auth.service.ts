import { recordAuthFailure } from "@shared/security/auth-failure.js";
import { withTransaction } from "@shared/database/transaction.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    BadRequestError,
    ErrorCode,
    ForbiddenError,
    NotFoundError,
    UnauthorizedError,
} from "@shared/errors/app.error.js";
import {
    hashPassword,
    verifyAgainstDummy,
    verifyPassword,
} from "@shared/security/password.service.js";
import { logger } from "@utils/logger.js";
import { current_terms_version } from "@modules/user-auth/constants/user-auth.constants.js";
import type { UserDoc } from "@modules/user-auth/models/user.model.js";
import {
    userRepository,
    type UserRepository,
} from "@modules/user-auth/repositories/user.repository.js";
import {
    userRoleRepository,
    type UserRoleRepository,
} from "@modules/user-auth/repositories/user-role.repository.js";
import { userLoginThrottle } from "@modules/user-auth/services/user-login-throttle.js";
import type { LoginThrottleService } from "@shared/security/login-throttle.service.js";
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
import {
    userVerificationService,
    type UserVerificationService,
} from "@modules/user-auth/services/user-verification.service.js";
import type {
    AuthenticatedUser,
    UserClientInfo,
} from "@modules/user-auth/types/user-auth.types.js";
import type {
    LoginInput,
    SignUpInput,
    VerifyEmailInput,
} from "@modules/user-auth/validations/user-auth.validation.js";

export interface SignInResult {
    readonly token: string;
    readonly sessionExpiresAt: Date;
    readonly persistent: boolean;
    readonly user: Pick<AuthenticatedUser, "id" | "email" | "name" | "roles">;
}

const invalidCredentials = (): UnauthorizedError => {
    // Fixed external message: never reveals whether the account exists.
    recordAuthFailure("user", "invalid_credentials");
    return new UnauthorizedError("Invalid email or password", {
        code: ErrorCode.INVALID_CREDENTIALS,
    });
};

const invalidCode = (): BadRequestError =>
    new BadRequestError("That code is invalid or has expired.", { code: ErrorCode.INVALID_TOKEN });

const isDuplicateKey = (err: unknown): boolean =>
    typeof err === "object" && err !== null && (err as { code?: unknown }).code === 11000;

export class UserAuthService {
    constructor(
        private readonly users: UserRepository = userRepository,
        private readonly roles: UserRoleRepository = userRoleRepository,
        private readonly sessions: UserSessionService = userSessionService,
        private readonly verification: UserVerificationService = userVerificationService,
        private readonly mail: UserMailService = userMailService,
        private readonly throttle: LoginThrottleService = userLoginThrottle,
        private readonly audit: AuditService = auditService,
        private readonly outbox: OutboxService = outboxService,
    ) {}

    /**
     * Always answers the same way (UA-10): a known active email gets an
     * "already registered" message instead of a code, and nothing is revealed.
     */
    public async signUp(input: SignUpInput): Promise<void> {
        const passwordHash = await hashPassword(input.password);
        const existing = await this.users.findByEmail(input.email);

        if (existing && existing.status !== "pending") {
            try {
                await this.outbox.enqueue({
                    aggregateType: "user",
                    aggregateId: existing._id.toString(),
                    type: mail_event_types.userAlreadyRegistered,
                    payload: { userId: existing._id.toString() },
                    dedupeKey: `user:${existing._id.toString()}:already-registered:${existing.updatedAt.toISOString()}`,
                });
            } catch (err) {
                if (!isDuplicateKey(err)) {
                    logger.warn(
                        { err },
                        "already-registered outbox enqueue failed; falling back to direct mail",
                    );
                    await this.mail.sendAlreadyRegistered({
                        to: existing.email,
                        name: existing.name,
                    });
                }
            }
            return;
        }

        try {
            const now = new Date();
            await withTransaction(async (session) => {
                const fields = {
                    name: input.name,
                    passwordHash,
                    termsVersion: current_terms_version,
                    termsAcceptedAt: now,
                };
                let user: UserDoc;
                if (existing) {
                    const updated = await this.users.updateById(
                        existing._id,
                        { $set: fields },
                        { session },
                    );
                    if (!updated) throw invalidCode();
                    user = updated;
                    await this.roles.deleteMany({ userId: user._id }, { session });
                } else {
                    user = await this.users.create(
                        { email: input.email, status: "pending", ...fields },
                        { session },
                    );
                }
                await this.roles.create({ userId: user._id, role: input.role }, { session });
                await this.audit.record(
                    {
                        event: "user.signed_up",
                        actorId: user._id,
                        targetType: "user",
                        targetId: user._id,
                        metadata: { role: input.role },
                    },
                    { session },
                );
                const issuedCode = await this.verification.issue(user._id, now, { session });
                if (issuedCode) {
                    await this.outbox.enqueue(
                        {
                            aggregateType: "user",
                            aggregateId: user._id.toString(),
                            type: mail_event_types.userVerificationCode,
                            payload: {
                                userId: user._id.toString(),
                                sealedCode: sealMailSecret(
                                    issuedCode,
                                    defaultMailHandlerDeps().sealingKey,
                                ),
                            },
                            dedupeKey: `user:${user._id.toString()}:verification:${now.toISOString()}`,
                        },
                        { session },
                    );
                }
                return { user: user._id.toString(), code: issuedCode };
            });
        } catch (err) {
            if (isDuplicateKey(err)) return;
            throw err;
        }
    }

    /** Silent for unknown, active or throttled addresses. */
    public async resendCode(email: string): Promise<void> {
        const user = await this.users.findByEmail(email);
        if (user?.status !== "pending") return;

        const code = await this.verification.issue(user._id);
        if (!code) return;
        try {
            await this.outbox.enqueue({
                aggregateType: "user",
                aggregateId: user._id.toString(),
                type: mail_event_types.userVerificationCode,
                payload: {
                    userId: user._id.toString(),
                    sealedCode: sealMailSecret(code, defaultMailHandlerDeps().sealingKey),
                },
                dedupeKey: `user:${user._id.toString()}:verification:${new Date().toISOString()}`,
            });
        } catch (err) {
            if (!isDuplicateKey(err)) {
                logger.warn(
                    { err },
                    "verification outbox enqueue failed; falling back to direct mail",
                );
                await this.mail.sendVerificationCode({ to: user.email, name: user.name, code });
            }
        }
    }

    public async verifyEmail(
        input: VerifyEmailInput,
        client: UserClientInfo,
    ): Promise<SignInResult> {
        const user = await this.users.findByEmail(input.email);
        if (user?.status !== "pending") throw invalidCode();

        const now = new Date();
        const session = await withTransaction(async (txn) => {
            const spent = await this.verification.consume(user._id, input.code, now, {
                session: txn,
            });
            if (!spent) return null;

            await this.users.updateById(
                user._id,
                { $set: { status: "active", emailVerifiedAt: now, lastLoginAt: now } },
                { session: txn },
            );
            const created = await this.sessions.create(user, input.remember, client, now, {
                session: txn,
            });
            await this.audit.record(
                {
                    event: "user.email_verified",
                    actorId: user._id,
                    targetType: "user",
                    targetId: user._id,
                    metadata: { sessionId: created.id },
                },
                { session: txn },
            );
            return created;
        });

        if (!session) {
            await this.verification.recordFailure(user._id);
            throw invalidCode();
        }
        return this.result(user, session);
    }

    public async login(input: LoginInput, client: UserClientInfo): Promise<SignInResult> {
        const key = this.throttle.keyFor(input.email);
        await this.throttle.assertAllowed(key);

        const user = await this.users.findByEmailWithPassword(input.email);
        const passwordMatches = user?.passwordHash
            ? await verifyPassword(user.passwordHash, input.password)
            : await verifyAgainstDummy(input.password);

        if (!user || !passwordMatches || user.status === "suspended") {
            await this.throttle.recordFailure(key);
            await this.auditFailure(input.email, user, passwordMatches);
            throw invalidCredentials();
        }
        if (user.status === "pending") {
            throw new ForbiddenError("Verify your email first. We can send a new code.", {
                code: ErrorCode.EMAIL_NOT_VERIFIED,
            });
        }

        await this.throttle.reset(key);
        const session = await withTransaction(async (txn) => {
            await this.users.updateById(
                user._id,
                { $set: { lastLoginAt: new Date() } },
                { session: txn },
            );
            const created = await this.sessions.create(user, input.remember, client, new Date(), {
                session: txn,
            });
            await this.audit.record(
                {
                    event: "user.login_succeeded",
                    actorId: user._id,
                    targetType: "user",
                    targetId: user._id,
                    metadata: { sessionId: created.id, remember: input.remember },
                },
                { session: txn },
            );
            return created;
        });
        return this.result(user, session);
    }

    public logout(userId: string, sessionId: string): Promise<void> {
        return withTransaction(async (session) => {
            await this.sessions.revoke(sessionId, "logout", { session });
            await this.audit.record(
                {
                    event: "user.logout",
                    actorId: userId,
                    targetType: "user",
                    targetId: userId,
                    metadata: { sessionId },
                },
                { session },
            );
        });
    }

    public async revokeSession(userId: string, sessionId: string): Promise<void> {
        const revoked = await withTransaction(async (session) => {
            if (!(await this.sessions.revokeOwned(userId, sessionId, { session }))) return false;
            await this.audit.record(
                {
                    event: "user.session_revoked",
                    actorId: userId,
                    targetType: "user",
                    targetId: userId,
                    metadata: { sessionId },
                },
                { session },
            );
            return true;
        });
        if (!revoked) throw new NotFoundError("Session not found");
    }

    public logoutAll(userId: string): Promise<number> {
        return withTransaction(async (session) => {
            const revokedSessions = await this.sessions.revokeAllForUser(userId, "logout_all", {
                session,
            });
            await this.audit.record(
                {
                    event: "user.logout_all_devices",
                    actorId: userId,
                    targetType: "user",
                    targetId: userId,
                    metadata: { revokedSessions },
                },
                { session },
            );
            return revokedSessions;
        });
    }

    private async result(
        user: UserDoc,
        session: { token: string; expiresAt: Date; persistent: boolean },
    ): Promise<SignInResult> {
        return {
            token: session.token,
            sessionExpiresAt: session.expiresAt,
            persistent: session.persistent,
            user: {
                id: user._id.toString(),
                email: user.email,
                name: user.name,
                roles: await this.roles.rolesOf(user._id),
            },
        };
    }

    /** A failed sign-in changes no state, so an audit outage must not turn a 401 into a 500. */
    private async auditFailure(
        email: string,
        user: UserDoc | null,
        passwordMatches: boolean,
    ): Promise<void> {
        const reason = !user
            ? "unknown_account"
            : !passwordMatches
              ? "wrong_password"
              : "account_suspended";
        try {
            await this.audit.record({
                event: "user.login_failed",
                actorEmail: email,
                ...(user && { targetType: "user" as const, targetId: user._id }),
                metadata: { reason },
            });
        } catch (err) {
            logger.error({ err }, "failed to write user login_failed audit event");
        }
    }
}

export const userAuthService = new UserAuthService();
