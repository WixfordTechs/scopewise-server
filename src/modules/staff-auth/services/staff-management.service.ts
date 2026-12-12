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

    public async changeRole(
        actor: AuthenticatedStaff,
        staffId: string,
        role: StaffRole,
    ): Promise<StaffDoc> {
        const target = await this.load(staffId);
        this.assertNotSelf(actor, target, "You cannot change your own role.");
        if (target.role === role) return target;

        const demotesAdmin = target.role === "admin" && target.status === "active";
        if (demotesAdmin) await this.assertAnotherActiveAdmin();

        const updated = await this.staff.updateById(target._id, { $set: { role } });
        if (demotesAdmin && (await this.activeAdmins()) === 0) {
            await this.staff.updateById(target._id, { $set: { role: target.role } });
            throw lastAdminError();
        }

        await this.sessionService.revokeAllForStaff(target._id, "role_changed");
        return updated ?? target;
    }

    public async suspend(actor: AuthenticatedStaff, staffId: string): Promise<StaffDoc> {
        const target = await this.load(staffId);
        this.assertNotSelf(actor, target, "You cannot suspend your own account.");
        if (target.status === "suspended")
            throw new ConflictError("This account is already suspended.");

        const wasActiveAdmin = target.role === "admin" && target.status === "active";
        if (wasActiveAdmin) await this.assertAnotherActiveAdmin();

        const updated = await this.staff.updateById(target._id, {
            $set: { status: "suspended", suspendedAt: new Date() },
        });
        if (wasActiveAdmin && (await this.activeAdmins()) === 0) {
            await this.staff.updateById(target._id, {
                $set: { status: target.status },
                $unset: { suspendedAt: "" },
            });
            throw lastAdminError();
        }

        await this.sessionService.revokeAllForStaff(target._id, "suspended");
        await this.tokens.deleteForStaff(target._id, "invite");
        await this.tokens.deleteForStaff(target._id, "password_reset");
        return updated ?? target;
    }

    /** Restores `active` when a password exists; otherwise back to `invited` (resend the invitation). */
    public async reactivate(staffId: string): Promise<StaffDoc> {
        const target = await this.staff.findByIdWithPassword(staffId);
        if (!target) throw new NotFoundError("Staff member not found");
        if (target.status !== "suspended") {
            throw new ConflictError("Only suspended accounts can be reactivated.");
        }

        const updated = await this.staff.updateById(target._id, {
            $set: { status: target.passwordHash ? "active" : "invited" },
            $unset: { suspendedAt: "" },
        });
        return updated ?? target;
    }

    public async setOwnIdleTimeout(
        actor: AuthenticatedStaff,
        minutes: IdleTimeoutMinutes,
    ): Promise<void> {
        await this.staff.updateById(actor.id, { $set: { sessionIdleMinutes: minutes } });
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
        const session = await this.sessions.findById(sessionId);
        if (!session || session.revokedAt) throw new NotFoundError("Session not found");
        await this.sessions.revokeById(session._id, "revoked_by_admin");
    }

    private async load(staffId: string): Promise<StaffDoc> {
        const staff = await this.staff.findById(staffId);
        if (!staff) throw new NotFoundError("Staff member not found");
        return staff;
    }

    private assertNotSelf(actor: AuthenticatedStaff, target: StaffDoc, message: string): void {
        if (target._id.toString() === actor.id) throw new ConflictError(message);
    }

    private activeAdmins(): Promise<number> {
        return this.staff.countByStatusAndRole("active", "admin");
    }

    private async assertAnotherActiveAdmin(): Promise<void> {
        if ((await this.activeAdmins()) <= 1) throw lastAdminError();
    }
}

export const staffManagementService = new StaffManagementService();
