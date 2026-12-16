import type { ClientSession } from "mongoose";
import {
    staffNotificationProducer,
    type StaffNotificationProducer,
} from "@modules/notifications/staff-notification.producer.js";
import { withTransaction } from "@shared/database/transaction.js";
import {
    staffTwoFactorChallengeRepository,
    type StaffTwoFactorChallengeRepository,
} from "@modules/staff-auth/repositories/staff-two-factor-challenge.repository.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ConflictError, NotFoundError } from "@shared/errors/app.error.js";
import type {
    IdleTimeoutMinutes,
    StaffRole,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import type { StaffDoc } from "@modules/staff-auth/models/staff.model.js";
import {
    staffRepository,
    type StaffRepository,
} from "@modules/staff-auth/repositories/staff.repository.js";
import {
    staffSessionRepository,
    type StaffSessionRepository,
} from "@modules/staff-auth/repositories/staff-session.repository.js";
import {
    staffTokenRepository,
    type StaffTokenRepository,
} from "@modules/staff-auth/repositories/staff-token.repository.js";
import {
    staffSessionService,
    type StaffSessionService,
} from "@modules/staff-auth/services/staff-session.service.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";

export interface StaffMemberView {
    readonly staff: StaffDoc;
    readonly lastActiveAt: Date | null;
}

export interface ActiveSessionView {
    readonly id: string;
    readonly staffId: string;
    readonly staffName: string | null;
    readonly staffEmail: string;
    readonly userAgent: string | null;
    readonly createdAt: Date;
    readonly lastSeenAt: Date;
    readonly current: boolean;
}

const lastAdminError = (): ConflictError =>
    new ConflictError("At least one active admin is required.");

export class StaffManagementService {
    constructor(
        private readonly staff: StaffRepository = staffRepository,
        private readonly sessions: StaffSessionRepository = staffSessionRepository,
        private readonly tokens: StaffTokenRepository = staffTokenRepository,
        private readonly sessionService: StaffSessionService = staffSessionService,
        private readonly audit: AuditService = auditService,
        private readonly challenges: StaffTwoFactorChallengeRepository = staffTwoFactorChallengeRepository,
        private readonly notices: StaffNotificationProducer = staffNotificationProducer,
    ) {}

    public async list(): Promise<StaffMemberView[]> {
        const [members, activity] = await Promise.all([
            this.staff.findMany({}, { sort: "createdAt", limit: 500 }),
            this.sessions.latestActivityByStaff(),
        ]);
        return members.map((staff) => ({
            staff,
            lastActiveAt: activity.get(staff._id.toString()) ?? staff.lastLoginAt ?? null,
        }));
    }

    public changeRole(
        actor: AuthenticatedStaff,
        staffId: string,
        role: StaffRole,
    ): Promise<StaffDoc> {
        return withTransaction(async (session) => {
            const target = await this.load(staffId, session);
            this.assertNotSelf(actor, target, "You cannot change your own role.");
            if (target.role === role) return target;

            if (target.role === "admin" && target.status === "active") {
                await this.assertAnotherActiveAdmin(target, session);
            }

            const updated = await this.staff.updateById(
                target._id,
                { $set: { role } },
                { session },
            );
            const revokedSessions = await this.sessionService.revokeAllForStaff(
                target._id,
                "role_changed",
                { session },
            );
            await this.audit.record(
                {
                    event: "staff.role_changed",
                    actorId: actor.id,
                    targetType: "staff",
                    targetId: target._id,
                    metadata: {
                        changedFields: ["role"],
                        fromRole: target.role,
                        toRole: role,
                        revokedSessions,
                    },
                },
                { session },
            );
            await this.notices.roleChanged(
                { staffId: target._id.toString(), toRole: role },
                session,
            );
            return updated ?? target;
        });
    }

    public suspend(actor: AuthenticatedStaff, staffId: string): Promise<StaffDoc> {
        return withTransaction(async (session) => {
            const target = await this.load(staffId, session);
            this.assertNotSelf(actor, target, "You cannot suspend your own account.");
            if (target.status === "suspended") {
                throw new ConflictError("This account is already suspended.");
            }

            if (target.role === "admin" && target.status === "active") {
                await this.assertAnotherActiveAdmin(target, session);
            }

            const updated = await this.staff.updateById(
                target._id,
                { $set: { status: "suspended", suspendedAt: new Date() } },
                { session },
            );
            const revokedSessions = await this.sessionService.revokeAllForStaff(
                target._id,
                "suspended",
                { session },
            );
            await this.tokens.deleteForStaff(target._id, "invite", { session });
            await this.tokens.deleteForStaff(target._id, "password_reset", { session });
            await this.audit.record(
                {
                    event: "staff.suspended",
                    actorId: actor.id,
                    targetType: "staff",
                    targetId: target._id,
                    metadata: {
                        changedFields: ["status"],
                        fromStatus: target.status,
                        toStatus: "suspended",
                        revokedSessions,
                    },
                },
                { session },
            );
            await this.notices.accountSuspended({ staffId: target._id.toString() }, session);
            return updated ?? target;
        });
    }

    /** Restores `active` when a password exists; otherwise back to `invited` (resend the invitation). */
    public reactivate(actor: AuthenticatedStaff, staffId: string): Promise<StaffDoc> {
        return withTransaction(async (session) => {
            const target = await this.staff.findByIdWithPassword(staffId, { session });
            if (!target) throw new NotFoundError("Staff member not found");
            if (target.status !== "suspended") {
                throw new ConflictError("Only suspended accounts can be reactivated.");
            }

            const toStatus = target.passwordHash ? "active" : "invited";
            const updated = await this.staff.updateById(
                target._id,
                { $set: { status: toStatus }, $unset: { suspendedAt: "" } },
                { session },
            );
            await this.audit.record(
                {
                    event: "staff.reactivated",
                    actorId: actor.id,
                    targetType: "staff",
                    targetId: target._id,
                    metadata: {
                        changedFields: ["status"],
                        fromStatus: "suspended",
                        toStatus,
                    },
                },
                { session },
            );
            await this.notices.accountReactivated({ staffId: target._id.toString() }, session);
            return updated ?? target;
        });
    }

    public async setOwnIdleTimeout(
        actor: AuthenticatedStaff,
        minutes: IdleTimeoutMinutes,
    ): Promise<void> {
        await this.staff.updateById(actor.id, { $set: { sessionIdleMinutes: minutes } });
    }

    /** Lets a colleague who lost their phone and recovery codes enrol again at next sign-in. */
    public resetTwoFactor(actor: AuthenticatedStaff, staffId: string): Promise<StaffDoc> {
        return withTransaction(async (session) => {
            const target = await this.load(staffId, session);
            this.assertNotSelf(actor, target, "You cannot reset your own two-factor setup.");
            if (!target.twoFactorEnabled) {
                throw new ConflictError(
                    "Two-factor authentication is not enabled for this account.",
                );
            }

            const updated = await this.staff.updateById(
                target._id,
                {
                    $set: { twoFactorEnabled: false, twoFactorSecret: null },
                    $unset: { twoFactorLastStep: "", twoFactorRecoveryHashes: "" },
                },
                { session },
            );
            await this.challenges.deleteForStaff(target._id, { session });
            const revokedSessions = await this.sessionService.revokeAllForStaff(
                target._id,
                "two_factor_reset",
                { session },
            );
            await this.audit.record(
                {
                    event: "staff.two_factor_reset",
                    actorId: actor.id,
                    targetType: "staff",
                    targetId: target._id,
                    metadata: { revokedSessions },
                },
                { session },
            );
            return updated ?? target;
        });
    }

    public async listSessions(actor: AuthenticatedStaff): Promise<ActiveSessionView[]> {
        const now = new Date();
        const sessions = await this.sessions.listActive(now);
        const owners = await this.staff.findMany(
            { _id: { $in: [...new Set(sessions.map((s) => s.staffId.toString()))] } },
            { limit: 500 },
        );
        const byId = new Map(owners.map((owner) => [owner._id.toString(), owner]));

        return sessions.flatMap((session) => {
            const owner = byId.get(session.staffId.toString());
            if (owner?.status !== "active") return [];
            const idleUntil = session.lastSeenAt.getTime() + owner.sessionIdleMinutes * 60_000;
            if (idleUntil <= now.getTime()) return [];
            return [
                {
                    id: session._id.toString(),
                    staffId: owner._id.toString(),
                    staffName: owner.name ?? null,
                    staffEmail: owner.email,
                    userAgent: session.userAgent ?? null,
                    createdAt: session.createdAt,
                    lastSeenAt: session.lastSeenAt,
                    current: session._id.toString() === actor.sessionId,
                },
            ];
        });
    }

    public async revokeSession(actor: AuthenticatedStaff, sessionId: string): Promise<void> {
        if (sessionId === actor.sessionId) {
            throw new ConflictError("Use sign out to end your current session.");
        }
        await withTransaction(async (session) => {
            const found = await this.sessions.findById(sessionId, undefined, { session });
            if (!found || found.revokedAt) throw new NotFoundError("Session not found");

            await this.sessions.revokeById(found._id, "revoked_by_admin", { session });
            await this.audit.record(
                {
                    event: "staff.session_revoked",
                    actorId: actor.id,
                    targetType: "staff",
                    targetId: found.staffId,
                    metadata: { sessionId: found._id.toString() },
                },
                { session },
            );
        });
    }

    private async load(staffId: string, session: ClientSession): Promise<StaffDoc> {
        const staff = await this.staff.findById(staffId, undefined, { session });
        if (!staff) throw new NotFoundError("Staff member not found");
        return staff;
    }

    private assertNotSelf(actor: AuthenticatedStaff, target: StaffDoc, message: string): void {
        if (target._id.toString() === actor.id) throw new ConflictError(message);
    }

    private async assertAnotherActiveAdmin(
        target: StaffDoc,
        session: ClientSession,
    ): Promise<void> {
        await this.staff.lockActiveAdmins({ session });
        if ((await this.staff.countActiveAdminsExcept(target._id, { session })) === 0) {
            throw lastAdminError();
        }
    }
}

export const staffManagementService = new StaffManagementService();
