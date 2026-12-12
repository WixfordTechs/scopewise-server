import {
    userDataService,
    type UserDataService,
} from "@modules/user-auth/services/user-data.service.js";
import { Types } from "mongoose";
import type { RepositoryOptions } from "@repositories/base.repository.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { hashToken, issueToken } from "@shared/security/token.service.js";
import {
    remembered_session_lifetime_ms,
    session_idle_timeout_ms,
    session_last_seen_write_interval_ms,
    short_session_lifetime_ms,
} from "@modules/user-auth/constants/user-auth.constants.js";
import type { UserDoc } from "@modules/user-auth/models/user.model.js";
import {
    userRepository,
    type UserRepository,
} from "@modules/user-auth/repositories/user.repository.js";
import {
    userRoleRepository,
    type UserRoleRepository,
} from "@modules/user-auth/repositories/user-role.repository.js";
import {
    userSessionRepository,
    type UserSessionRepository,
} from "@modules/user-auth/repositories/user-session.repository.js";
import type {
    AuthenticatedUser,
    UserClientInfo,
} from "@modules/user-auth/types/user-auth.types.js";

export interface CreatedUserSession {
    readonly id: string;
    readonly token: string;
    readonly expiresAt: Date;
    readonly persistent: boolean;
}

export interface UserSessionView {
    readonly id: string;
    readonly current: boolean;
    readonly persistent: boolean;
    readonly userAgent: string | null;
    readonly createdAt: Date;
    readonly lastSeenAt: Date;
    readonly expiresAt: Date;
}

const invalid = (): UnauthorizedError => new UnauthorizedError("Authentication required");

export class UserSessionService {
    constructor(
        private readonly sessions: UserSessionRepository = userSessionRepository,
        private readonly users: UserRepository = userRepository,
        private readonly roles: UserRoleRepository = userRoleRepository,
        private readonly data: UserDataService = userDataService,
    ) {}

    /** `remember` picks 30 days; otherwise 12 hours and the BFF sets a browser-session cookie. */
    public async create(
        user: Pick<UserDoc, "_id">,
        remember: boolean,
        client: Partial<UserClientInfo> = {},
        now = new Date(),
        options: RepositoryOptions = {},
    ): Promise<CreatedUserSession> {
        const { token, tokenHash } = issueToken();
        const lifetime = remember ? remembered_session_lifetime_ms : short_session_lifetime_ms;
        const expiresAt = new Date(now.getTime() + lifetime);
        const created = await this.sessions.create(
            {
                userId: user._id,
                tokenHash,
                persistent: remember,
                lastSeenAt: now,
                expiresAt,
                ...(client.userAgent && { userAgent: client.userAgent.slice(0, 200) }),
            },
            options,
        );
        // Signing in cancels a pending account deletion (DS-03).
        await this.data.cancelOnSignIn(user._id, options);
        return { id: created._id.toString(), token, expiresAt, persistent: remember };
    }

    /** Neither expiry is ever extended in the cookie: idle time is measured here. */
    public async authenticate(token: string, now = new Date()): Promise<AuthenticatedUser> {
        const session = await this.sessions.findByTokenHash(hashToken(token));
        if (!session || session.revokedAt || session.expiresAt <= now) throw invalid();

        const user = await this.users.findById(session.userId);
        if (user?.status !== "active") throw invalid();

        const idleExpiresAt = new Date(session.lastSeenAt.getTime() + session_idle_timeout_ms);
        if (idleExpiresAt <= now) {
            await this.sessions.revokeById(session._id, "idle");
            throw invalid();
        }

        const stale = now.getTime() - session.lastSeenAt.getTime();
        if (stale > session_last_seen_write_interval_ms) {
            await this.sessions.updateById(session._id, { $set: { lastSeenAt: now } });
        }

        return {
            id: user._id.toString(),
            email: user.email,
            name: user.name,
            roles: await this.roles.rolesOf(user._id),
            sessionId: session._id.toString(),
            persistent: session.persistent,
            sessionExpiresAt: session.expiresAt,
            idleExpiresAt:
                stale > session_last_seen_write_interval_ms
                    ? new Date(now.getTime() + session_idle_timeout_ms)
                    : idleExpiresAt,
        };
    }

    public async listForUser(
        userId: string | Types.ObjectId,
        currentSessionId: string,
        now = new Date(),
    ): Promise<UserSessionView[]> {
        const id = typeof userId === "string" ? new Types.ObjectId(userId) : userId;
        const sessions = await this.sessions.listActiveForUser(id, now);
        return sessions
            .filter((s) => s.lastSeenAt.getTime() + session_idle_timeout_ms > now.getTime())
            .map((s) => ({
                id: s._id.toString(),
                current: s._id.toString() === currentSessionId,
                persistent: s.persistent,
                userAgent: s.userAgent ?? null,
                createdAt: s.createdAt,
                lastSeenAt: s.lastSeenAt,
                expiresAt: s.expiresAt,
            }));
    }

    /** False when the session is not this user's, so one account cannot probe another's ids. */
    public async revokeOwned(
        userId: string,
        sessionId: string,
        options: RepositoryOptions = {},
    ): Promise<boolean> {
        const found = await this.sessions.findById(sessionId, undefined, options);
        if (found?.userId.toString() !== userId || found.revokedAt) return false;
        await this.sessions.revokeById(found._id, "revoked_by_user", options);
        return true;
    }

    public async revoke(
        sessionId: string,
        reason: string,
        options: RepositoryOptions = {},
    ): Promise<void> {
        await this.sessions.revokeById(new Types.ObjectId(sessionId), reason, options);
    }

    public revokeAllForUser(
        userId: string | Types.ObjectId,
        reason: string,
        options: RepositoryOptions & { readonly exceptId?: Types.ObjectId } = {},
    ): Promise<number> {
        const id = typeof userId === "string" ? new Types.ObjectId(userId) : userId;
        return this.sessions.revokeAllForUser(id, reason, options);
    }
}

export const userSessionService = new UserSessionService();
