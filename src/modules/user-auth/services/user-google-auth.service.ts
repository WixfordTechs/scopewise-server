import { withTransaction } from "@shared/database/transaction.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ErrorCode, ServiceUnavailableError, UnauthorizedError } from "@shared/errors/app.error.js";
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
import {
    googleTokenVerifier,
    type GoogleTokenVerifier,
} from "@modules/user-auth/services/google-token.verifier.js";
import {
    userMailService,
    type UserMailService,
} from "@modules/user-auth/services/user-mail.service.js";
import { mail_event_types } from "@modules/notifications/mail-handlers.js";
import { outboxService, type OutboxService } from "@shared/outbox/outbox.service.js";
import { UserTokenModel } from "@modules/user-auth/models/user-token.model.js";
import { UserVerificationCodeModel } from "@modules/user-auth/models/user-verification-code.model.js";
import type { SignInResult } from "@modules/user-auth/services/user-auth.service.js";
import {
    userSessionService,
    type UserSessionService,
} from "@modules/user-auth/services/user-session.service.js";
import type { UserRole } from "@modules/user-auth/constants/user-auth.constants.js";
import type { UserClientInfo } from "@modules/user-auth/types/user-auth.types.js";

export interface GoogleSignInInput {
    readonly idToken: string;
    readonly remember: boolean;
    readonly role?: UserRole | undefined;
    readonly acceptTerms?: boolean | undefined;
    readonly name?: string | undefined;
}

export type GoogleSignInResult =
    | (SignInResult & { readonly registrationRequired: false })
    | {
          readonly registrationRequired: true;
          readonly email: string;
          readonly name: string;
      };

const failed = (): UnauthorizedError =>
    new UnauthorizedError("Google sign-in failed. Try again.", { code: ErrorCode.INVALID_TOKEN });

export class UserGoogleAuthService {
    constructor(
        private readonly google: GoogleTokenVerifier = googleTokenVerifier,
        private readonly users: UserRepository = userRepository,
        private readonly roles: UserRoleRepository = userRoleRepository,
        private readonly sessions: UserSessionService = userSessionService,
        private readonly audit: AuditService = auditService,
        private readonly mail: UserMailService = userMailService,
        private readonly outbox: OutboxService = outboxService,
    ) {}

    /**
     * Existing Google link, else link by a verified email (UA-13), else a new account
     * once the person has chosen a role and accepted the terms (UA-12). An unfinished
     * sign-up is taken over the same way: Google proves the mailbox, so the old
     * password is dropped (UA-13a).
     */
    public async signIn(
        input: GoogleSignInInput,
        client: UserClientInfo,
    ): Promise<GoogleSignInResult> {
        if (!this.google.isConfigured()) {
            throw new ServiceUnavailableError("Google sign-in is not configured");
        }
        const profile = await this.google.verify(input.idToken);

        const linked = await this.users.findByGoogleSubject(profile.subject);
        if (linked) return this.finish(linked, input, client, false);

        const byEmail = await this.users.findByEmail(profile.email);
        if (byEmail) {
            if (byEmail.status === "suspended") throw failed();
            if (byEmail.status === "pending") {
                if (!input.role || input.acceptTerms !== true) {
                    return { registrationRequired: true, email: profile.email, name: profile.name };
                }
                return this.takeOverPending(byEmail, profile, input, client, input.role);
            }
            return this.finish(byEmail, input, client, true, profile.subject);
        }

        if (!input.role || input.acceptTerms !== true) {
            return { registrationRequired: true, email: profile.email, name: profile.name };
        }
        return this.register(profile, input, client, input.role);
    }

    private async finish(
        user: UserDoc,
        input: GoogleSignInInput,
        client: UserClientInfo,
        link: boolean,
        subject?: string,
    ): Promise<GoogleSignInResult> {
        if (user.status !== "active") throw failed();
        const now = new Date();
        const session = await withTransaction(async (txn) => {
            await this.users.updateById(
                user._id,
                { $set: { lastLoginAt: now, ...(link && subject && { googleSubject: subject }) } },
                { session: txn },
            );
            const created = await this.sessions.create(user, input.remember, client, now, {
                session: txn,
            });
            if (link) {
                await this.audit.record(
                    {
                        event: "user.google_linked",
                        actorId: user._id,
                        targetType: "user",
                        targetId: user._id,
                    },
                    { session: txn },
                );
            }
            await this.audit.record(
                {
                    event: "user.login_succeeded",
                    actorId: user._id,
                    targetType: "user",
                    targetId: user._id,
                    metadata: { sessionId: created.id, remember: input.remember, method: "google" },
                },
                { session: txn },
            );
            return created;
        });
        return this.result(user, session);
    }

    /** Nothing the earlier sign-up set (password, name, role, terms) survives. */
    private async takeOverPending(
        pending: UserDoc,
        profile: { subject: string; email: string; name: string },
        input: GoogleSignInInput,
        client: UserClientInfo,
        role: UserRole,
    ): Promise<GoogleSignInResult> {
        const now = new Date();
        const { user, session } = await withTransaction(async (txn) => {
            const user = await this.users.updateById(
                pending._id,
                {
                    $set: {
                        status: "active",
                        name: input.name ?? profile.name,
                        googleSubject: profile.subject,
                        emailVerifiedAt: now,
                        termsVersion: current_terms_version,
                        termsAcceptedAt: now,
                        lastLoginAt: now,
                    },
                    $unset: { passwordHash: "", passwordChangedAt: "" },
                },
                { session: txn },
            );
            if (!user) throw failed();
            await this.roles.deleteMany({ userId: pending._id }, { session: txn });
            await this.roles.create({ userId: pending._id, role }, { session: txn });
            await UserVerificationCodeModel.deleteOne({ _id: pending._id }, { session: txn });
            await UserTokenModel.deleteMany({ userId: pending._id }, { session: txn });
            const created = await this.sessions.create(user, input.remember, client, now, {
                session: txn,
            });
            await this.audit.record(
                {
                    event: "user.google_linked_and_activated",
                    actorId: pending._id,
                    targetType: "user",
                    targetId: pending._id,
                    metadata: { role },
                },
                { session: txn },
            );
            await this.audit.record(
                {
                    event: "user.login_succeeded",
                    actorId: pending._id,
                    targetType: "user",
                    targetId: pending._id,
                    metadata: { sessionId: created.id, remember: input.remember, method: "google" },
                },
                { session: txn },
            );
            await this.outbox.enqueue(
                {
                    aggregateType: "user",
                    aggregateId: user._id.toString(),
                    type: mail_event_types.userGoogleActivated,
                    payload: { userId: user._id.toString() },
                    dedupeKey: `user:${user._id.toString()}:google-activated:${now.toISOString()}`,
                },
                { session: txn },
            );
            return { user, session: created };
        });
        return this.result(user, session);
    }

    private async register(
        profile: { subject: string; email: string; name: string },
        input: GoogleSignInInput,
        client: UserClientInfo,
        role: UserRole,
    ): Promise<GoogleSignInResult> {
        const now = new Date();
        const { user, session } = await withTransaction(async (txn) => {
            const user = await this.users.create(
                {
                    email: profile.email,
                    name: input.name ?? profile.name,
                    status: "active",
                    googleSubject: profile.subject,
                    emailVerifiedAt: now,
                    termsVersion: current_terms_version,
                    termsAcceptedAt: now,
                    lastLoginAt: now,
                },
                { session: txn },
            );
            await this.roles.create({ userId: user._id, role }, { session: txn });
            const created = await this.sessions.create(user, input.remember, client, now, {
                session: txn,
            });
            await this.audit.record(
                {
                    event: "user.signed_up",
                    actorId: user._id,
                    targetType: "user",
                    targetId: user._id,
                    metadata: { role, method: "google" },
                },
                { session: txn },
            );
            return { user, session: created };
        });
        return this.result(user, session);
    }

    private async result(
        user: UserDoc,
        session: { token: string; expiresAt: Date; persistent: boolean },
    ): Promise<GoogleSignInResult> {
        return {
            registrationRequired: false,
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
}

export const userGoogleAuthService = new UserGoogleAuthService();
