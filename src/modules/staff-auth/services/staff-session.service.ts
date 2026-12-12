import { Types } from "mongoose";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import {
    role_permissions,
    session_absolute_lifetime_ms,
    session_last_seen_write_interval_ms,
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
import { hashToken, issueToken } from "@modules/staff-auth/services/token.service.js";
import type {
    AuthenticatedStaff,
    StaffClientInfo,
} from "@modules/staff-auth/types/staff-auth.types.js";

export interface CreatedSession {
    readonly token: string;
    readonly expiresAt: Date;
}

const invalid = (): UnauthorizedError => new UnauthorizedError("Authentication required");

export class StaffSessionService {
    constructor(
        private readonly sessions: StaffSessionRepository = staffSessionRepository,
        private readonly staff: StaffRepository = staffRepository,
    ) {}

    public async create(
        staff: Pick<StaffDoc, "_id">,
        client: Partial<StaffClientInfo> = {},
        now = new Date(),
    ): Promise<CreatedSession> {
        const { token, tokenHash } = issueToken();
        const expiresAt = new Date(now.getTime() + session_absolute_lifetime_ms);
        await this.sessions.create({
            staffId: staff._id,
            tokenHash,
            lastSeenAt: now,
            expiresAt,
            ...(client.userAgent && { userAgent: client.userAgent.slice(0, 200) }),
        });
        return { token, expiresAt };
    }

    /** The cookie is never extended: idle expiry is tracked here, absolute expiry is fixed. */
    public async authenticate(token: string, now = new Date()): Promise<AuthenticatedStaff> {
        const session = await this.sessions.findByTokenHash(hashToken(token));
        if (!session || session.revokedAt || session.expiresAt <= now) throw invalid();

        const staff = await this.staff.findById(session.staffId);
        if (staff?.status !== "active") throw invalid();

        const idleExpiresAt = new Date(
            session.lastSeenAt.getTime() + staff.sessionIdleMinutes * 60_000,
        );
        if (idleExpiresAt <= now) {
            await this.sessions.revokeById(session._id, "idle");
            throw invalid();
        }

        const stale = now.getTime() - session.lastSeenAt.getTime();
        const effectiveIdleExpiresAt =
            stale > session_last_seen_write_interval_ms
                ? await this.touch(session._id, staff.sessionIdleMinutes, now)
                : idleExpiresAt;

        return {
            id: staff._id.toString(),
            email: staff.email,
            ...(staff.name && { name: staff.name }),
            role: staff.role,
            permissions: role_permissions[staff.role],
            sessionId: session._id.toString(),
            sessionIdleMinutes: staff.sessionIdleMinutes,
            twoFactorEnabled: staff.twoFactorEnabled,
            sessionExpiresAt: session.expiresAt,
            idleExpiresAt: effectiveIdleExpiresAt,
        };
    }

    public async revoke(sessionId: string, reason: string): Promise<void> {
        await this.sessions.revokeById(this.toId(sessionId), reason);
    }

    public revokeAllForStaff(staffId: string | Types.ObjectId, reason: string): Promise<number> {
        return this.sessions.revokeAllForStaff(this.toId(staffId), reason);
    }

    private async touch(id: Types.ObjectId, idleMinutes: number, now: Date): Promise<Date> {
        await this.sessions.updateById(id, { $set: { lastSeenAt: now } });
        return new Date(now.getTime() + idleMinutes * 60_000);
    }

    private toId(id: string | Types.ObjectId): Types.ObjectId {
        return typeof id === "string" ? new Types.ObjectId(id) : id;
    }
}

export const staffSessionService = new StaffSessionService();
