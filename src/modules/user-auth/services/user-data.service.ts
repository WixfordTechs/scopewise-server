import { Types, type ClientSession } from "mongoose";
import { withTransaction } from "@shared/database/transaction.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { auditRepository, type AuditRepository } from "@shared/audit/audit.repository.js";
import {
    BadRequestError,
    ConflictError,
    ErrorCode,
    ForbiddenError,
    NotFoundError,
    UnauthorizedError,
} from "@shared/errors/app.error.js";
import { verifyPassword } from "@shared/security/password.service.js";
import { hashToken, issueToken } from "@shared/security/token.service.js";
import { logger } from "@utils/logger.js";
import {
    deletion_grace_ms,
    erasure_batch_size,
    export_activity_limit,
    export_link_ttl_ms,
    export_request_cooldown_ms,
} from "@modules/user-auth/constants/user-auth.constants.js";
import { briefService } from "@modules/brief/services/brief.service.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserTokenModel } from "@modules/user-auth/models/user-token.model.js";
import { UserVerificationCodeModel } from "@modules/user-auth/models/user-verification-code.model.js";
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
import {
    userTokenRepository,
    type UserTokenRepository,
} from "@modules/user-auth/repositories/user-token.repository.js";
import {
    googleTokenVerifier,
    type GoogleTokenVerifier,
} from "@modules/user-auth/services/google-token.verifier.js";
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
import type { AuthenticatedUser } from "@modules/user-auth/types/user-auth.types.js";

export interface ReauthProof {
    readonly password?: string | undefined;
    readonly idToken?: string | undefined;
}

const invalidLink = (): BadRequestError =>
    new BadRequestError("This link is invalid or has expired.", { code: ErrorCode.INVALID_TOKEN });

const wrongProof = (): UnauthorizedError =>
    new UnauthorizedError("We could not confirm it is you.", {
        code: ErrorCode.INVALID_CREDENTIALS,
    });

/** Drops the last part of an address: enough to show where from, not who (DS-07). */
export const shortenIp = (ip: string | undefined): string | null => {
    if (!ip) return null;
    if (ip.includes(":")) return `${ip.split(":").slice(0, 3).join(":")}::`;
    const parts = ip.split(".");
    return parts.length === 4 ? `${parts.slice(0, 3).join(".")}.0` : null;
};

/** DS-02…DS-09: deletion with a grace period, erasure, and the data export. */
export class UserDataService {
    constructor(
        private readonly users: UserRepository = userRepository,
        private readonly roles: UserRoleRepository = userRoleRepository,
        private readonly sessions: UserSessionRepository = userSessionRepository,
        private readonly tokens: UserTokenRepository = userTokenRepository,
        private readonly audits: AuditRepository = auditRepository,
        private readonly audit: AuditService = auditService,
        private readonly mail: UserMailService = userMailService,
        private readonly google: GoogleTokenVerifier = googleTokenVerifier,
        private readonly outbox: OutboxService = outboxService,
    ) {}

    /** Needs the password, or a fresh Google sign-in for accounts without one. */
    public async requestDeletion(
        actor: AuthenticatedUser,
        proof: ReauthProof,
        now = new Date(),
    ): Promise<{ readonly scheduledFor: Date }> {
        const user = await this.users.findOne({ _id: actor.id }, "+passwordHash");
        if (user?.status !== "active") throw new UnauthorizedError("Authentication required");
        const method = await this.confirm(user, proof);

        if (user.deletionScheduledAt) return { scheduledFor: user.deletionScheduledAt };

        const scheduledFor = new Date(now.getTime() + deletion_grace_ms);
        await withTransaction(async (session) => {
            await this.users.updateById(
                user._id,
                { $set: { deletionScheduledAt: scheduledFor } },
                { session },
            );
            await this.audit.record(
                {
                    event: "user.deletion_requested",
                    actorId: user._id,
                    targetType: "user",
                    targetId: user._id,
                    metadata: { method },
                },
                { session },
            );
            await this.outbox.enqueue(
                {
                    aggregateType: "user",
                    aggregateId: user._id.toString(),
                    type: mail_event_types.userDeletionScheduled,
                    payload: {
                        userId: user._id.toString(),
                        scheduledFor: scheduledFor.toISOString(),
                    },
                    dedupeKey: `user:${user._id.toString()}:deletion-scheduled:${scheduledFor.toISOString()}`,
                },
                { session },
            );
        });
        return { scheduledFor };
    }

    /** Idempotent: nothing happens when no deletion is pending. */
    public async cancelDeletion(userId: string): Promise<void> {
        await withTransaction(async (session) => {
            await this.clearSchedule(userId, "requested", session);
        });
    }

    /** Signing in cancels a pending deletion (DS-03). Runs inside the sign-in transaction. */
    public async cancelOnSignIn(
        userId: Types.ObjectId,
        options: { session?: ClientSession } = {},
    ): Promise<void> {
        await this.clearSchedule(userId.toString(), "signed_in", options.session);
    }

    public async requestExport(actor: AuthenticatedUser, now = new Date()): Promise<void> {
        const user = await this.users.findById(actor.id);
        if (user?.status !== "active") throw new UnauthorizedError("Authentication required");

        const latest = await this.tokens.findLatestForUser(user._id, "data_export");
        if (latest && now.getTime() - latest.createdAt.getTime() < export_request_cooldown_ms) {
            return;
        }

        const { token, tokenHash } = issueToken();
        await withTransaction(async (session) => {
            await this.tokens.deleteForUser(user._id, "data_export", { session });
            await this.tokens.create(
                {
                    userId: user._id,
                    purpose: "data_export",
                    tokenHash,
                    expiresAt: new Date(now.getTime() + export_link_ttl_ms),
                },
                { session },
            );
            await this.audit.record(
                {
                    event: "user.export_requested",
                    actorId: user._id,
                    targetType: "user",
                    targetId: user._id,
                },
                { session },
            );
            await this.outbox.enqueue(
                {
                    aggregateType: "user",
                    aggregateId: user._id.toString(),
                    type: mail_event_types.userDataExport,
                    payload: {
                        userId: user._id.toString(),
                        sealedToken: sealMailSecret(token, defaultMailHandlerDeps().sealingKey),
                    },
                    dedupeKey: `user:${user._id.toString()}:data-export:${now.toISOString()}`,
                },
                { session },
            );
        });
    }

    /** The link works once, and only for the account it was sent to. */
    public async download(actor: AuthenticatedUser, token: string, now = new Date()) {
        const found = await this.tokens.findUsable(hashToken(token), "data_export", now);
        if (found?.userId.toString() !== actor.id) throw invalidLink();

        const user = await this.users.findOne({ _id: found.userId }, "+passwordHash");
        if (user?.status !== "active") throw invalidLink();

        await withTransaction(async (session) => {
            if (!(await this.tokens.markUsed(found._id, { session }))) throw invalidLink();
            await this.audit.record(
                {
                    event: "user.export_downloaded",
                    actorId: user._id,
                    targetType: "user",
                    targetId: user._id,
                },
                { session },
            );
        });
        return this.buildExport(user, now);
    }

    /** One bounded pass: erases every account whose grace period is over. */
    public async erasePending(now = new Date(), signal?: AbortSignal): Promise<number> {
        const due = await this.users.findMany(
            { deletionScheduledAt: { $lte: now }, status: { $ne: "deleted" } },
            { limit: erasure_batch_size, sort: "deletionScheduledAt" },
        );
        let erased = 0;
        for (const user of due) {
            if (signal?.aborted) break;
            try {
                await this.erase(user, now);
                erased += 1;
            } catch (err) {
                logger.error({ err, userId: user._id.toString() }, "account erasure failed");
            }
        }
        return erased;
    }

    /**
     * M4-T13 / DS-11: a staff member erases an account immediately (no grace period), through the same module erase
     * steps a self-service deletion runs. The staff decision and its reason are audited in the same transaction.
     */
    public async eraseByStaff(
        staffId: string,
        userId: string,
        reason: string,
        now = new Date(),
    ): Promise<UserDoc> {
        if (!Types.ObjectId.isValid(userId)) throw new BadRequestError("That is not a valid id.");
        const user = await this.users.findById(new Types.ObjectId(userId));
        if (!user) throw new NotFoundError("That account no longer exists.");
        if (user.status === "deleted") throw new ConflictError("That account is already deleted.");
        await this.erase(user, now, { staffId, reason });
        const erased = await this.users.findById(user._id);
        if (!erased) throw new NotFoundError("That account no longer exists.");
        return erased;
    }

    private async erase(
        user: UserDoc,
        now: Date,
        by?: { staffId: string; reason: string },
    ): Promise<void> {
        const { email, name } = user;
        await withTransaction(async (session) => {
            await this.users.updateById(
                user._id,
                {
                    $set: {
                        email: `erased-${user._id.toString()}@erased.invalid`,
                        name: "Deleted user",
                        status: "deleted",
                        erasedAt: now,
                    },
                    $unset: {
                        passwordHash: "",
                        googleSubject: "",
                        phone: "",
                        emailVerifiedAt: "",
                        lastLoginAt: "",
                        passwordChangedAt: "",
                        suspendedAt: "",
                        preferences: "",
                        deletionScheduledAt: "",
                    },
                },
                { session },
            );
            await UserSessionModel.deleteMany({ userId: user._id }, { session });
            await UserTokenModel.deleteMany({ userId: user._id }, { session });
            await UserVerificationCodeModel.deleteOne({ _id: user._id }, { session });
            await UserRoleModel.deleteMany({ userId: user._id }, { session });
            // DS-11 (2026-12-15): a module cannot ship without its erase step. The brief is kept because it is
            // the basis of what was agreed with an agency; the client is anonymised. Runs in this transaction so
            // a failure rolls the whole erase back rather than leaving a half-anonymised account.
            const briefs = await briefService.eraseStep(user._id.toString(), now, { session });
            if (briefs > 0) {
                await this.audit.record(
                    {
                        event: "brief.anonymised",
                        actorId: user._id,
                        targetType: "user",
                        targetId: user._id,
                        metadata: { briefs },
                    },
                    { session },
                );
            }
            await this.audit.record(
                {
                    event: "user.account_erased",
                    actorId: user._id,
                    targetType: "user",
                    targetId: user._id,
                },
                { session },
            );
            if (by) {
                await this.audit.record(
                    {
                        event: "user.deleted_by_staff",
                        actorId: by.staffId,
                        targetType: "user",
                        targetId: user._id,
                        metadata: { reason: by.reason },
                    },
                    { session },
                );
            }
            // Erased notice: payload carries the pre-erasure snapshot needed
            // to address the email (the user row is already anonymised, so
            // the handler cannot re-read it). Enqueue stays inside the
            // transaction; no external side effect runs in the callback.
            await this.outbox.enqueue(
                {
                    aggregateType: "user",
                    aggregateId: user._id.toString(),
                    type: mail_event_types.userAccountErased,
                    payload: { userId: user._id.toString(), to: email, name },
                    dedupeKey: `user:${user._id.toString()}:account-erased:${now.toISOString()}`,
                },
                { session },
            );
        });
    }

    private async clearSchedule(
        userId: string,
        reason: "requested" | "signed_in",
        session?: ClientSession,
    ): Promise<boolean> {
        const options = session ? { session } : {};
        const modified = await this.users.updateMany(
            { _id: userId, deletionScheduledAt: { $exists: true }, status: { $ne: "deleted" } },
            { $unset: { deletionScheduledAt: "" } },
            options,
        );
        if (modified.modifiedCount === 0) return false;
        await this.audit.record(
            {
                event: "user.deletion_cancelled",
                actorId: userId,
                targetType: "user",
                targetId: userId,
                metadata: { reason },
            },
            options,
        );
        return true;
    }

    private async confirm(user: UserDoc, proof: ReauthProof): Promise<"password" | "google"> {
        if (proof.password !== undefined && user.passwordHash) {
            if (await verifyPassword(user.passwordHash, proof.password)) return "password";
            throw wrongProof();
        }
        if (proof.idToken !== undefined && user.googleSubject) {
            if (!this.google.isConfigured()) throw wrongProof();
            const profile = await this.google.verify(proof.idToken);
            if (profile.subject === user.googleSubject) return "google";
            throw wrongProof();
        }
        throw new ForbiddenError(
            user.passwordHash
                ? "Enter your password to confirm."
                : "Confirm with Google to continue.",
        );
    }

    private async buildExport(user: UserDoc, now: Date) {
        const [roles, sessions, events] = await Promise.all([
            this.roles.rolesOf(user._id),
            this.sessions.findMany({ userId: user._id }, { sort: "-createdAt", limit: 100 }),
            this.audits.page({ actorId: user._id, limit: export_activity_limit }),
        ]);
        return {
            generatedAt: now.toISOString(),
            account: {
                id: user._id.toString(),
                email: user.email,
                name: user.name,
                phone: user.phone ?? null,
                roles,
                createdAt: user.createdAt,
                emailVerifiedAt: user.emailVerifiedAt ?? null,
                signInMethods: [
                    ...(user.passwordHash ? ["password"] : []),
                    ...(user.googleSubject ? ["google"] : []),
                ],
                lastLoginAt: user.lastLoginAt ?? null,
            },
            consents: {
                termsVersion: user.termsVersion,
                termsAcceptedAt: user.termsAcceptedAt,
            },
            preferences: user.preferences ?? null,
            devices: sessions.map((row) => ({
                device: row.userAgent ?? null,
                signedInAt: row.createdAt,
                lastActiveAt: row.lastSeenAt,
                endedAt: row.revokedAt ?? null,
            })),
            activity: events.slice(0, export_activity_limit).map((event) => ({
                event: event.event,
                at: event.createdAt,
                ip: shortenIp(event.ip),
            })),
        };
    }
}

export const userDataService = new UserDataService();
