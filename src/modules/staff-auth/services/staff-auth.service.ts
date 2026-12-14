import { recordAuthFailure } from "@shared/security/auth-failure.js";
import { withTransaction } from "@shared/database/transaction.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { ErrorCode } from "@shared/errors/app.error.js";
import { logger } from "@utils/logger.js";
import type { StaffDoc } from "@modules/staff-auth/models/staff.model.js";
import {
    staffRepository,
    type StaffRepository,
} from "@modules/staff-auth/repositories/staff.repository.js";
import {
    loginThrottle,
    type LoginThrottleService,
} from "@modules/staff-auth/services/login-throttle.service.js";
import { verifyAgainstDummy, verifyPassword } from "@shared/security/password.service.js";
import { normalizeEmail } from "@modules/staff-auth/services/staff-email.policy.js";
import {
    staffSessionService,
    type StaffSessionService,
} from "@modules/staff-auth/services/staff-session.service.js";
import {
    staffTwoFactorService,
    type PendingChallenge,
    type StaffTwoFactorService,
} from "@modules/staff-auth/services/staff-two-factor.service.js";
import type { StaffClientInfo } from "@modules/staff-auth/types/staff-auth.types.js";

export interface SignedIn {
    readonly status: "signed_in";
    readonly token: string;
    readonly sessionExpiresAt: Date;
    readonly staff: StaffDoc;
}

export interface TwoFactorRequired extends PendingChallenge {
    readonly status: "two_factor_required";
}

export type LoginResult = SignedIn | TwoFactorRequired;

const invalidCredentials = (): UnauthorizedError => {
    // Fixed external message: never reveals whether the account exists.
    recordAuthFailure("staff", "invalid_credentials");
    return new UnauthorizedError("Invalid email or password", {
        code: ErrorCode.INVALID_CREDENTIALS,
    });
};

export class StaffAuthService {
    constructor(
        private readonly staff: StaffRepository = staffRepository,
        private readonly sessions: StaffSessionService = staffSessionService,
        private readonly throttle: LoginThrottleService = loginThrottle,
        private readonly audit: AuditService = auditService,
        private readonly twoFactor: StaffTwoFactorService = staffTwoFactorService,
    ) {}

    public async login(
        input: { readonly email: string; readonly password: string },
        client: StaffClientInfo,
    ): Promise<LoginResult> {
        const email = normalizeEmail(input.email);
        const key = this.throttle.keyFor(email);
        await this.throttle.assertAllowed(key);

        const staff = await this.staff.findByEmailWithPassword(email);
        const passwordMatches = staff?.passwordHash
            ? await verifyPassword(staff.passwordHash, input.password)
            : await verifyAgainstDummy(input.password);

        if (!staff || !passwordMatches || staff.status !== "active") {
            await this.throttle.recordFailure(key);
            await this.auditFailure(email, staff, passwordMatches);
            throw invalidCredentials();
        }

        await this.throttle.reset(key);

        const mode = this.twoFactor.modeFor(staff);
        if (mode) {
            return { status: "two_factor_required", ...(await this.twoFactor.issue(staff, mode)) };
        }

        const session = await withTransaction(async (txn) => {
            await this.staff.updateById(
                staff._id,
                { $set: { lastLoginAt: new Date() } },
                { session: txn },
            );
            const created = await this.sessions.create(staff, client, new Date(), { session: txn });
            await this.audit.record(
                {
                    event: "staff.login_succeeded",
                    actorId: staff._id,
                    targetType: "staff",
                    targetId: staff._id,
                    metadata: { sessionId: created.id },
                },
                { session: txn },
            );
            return created;
        });

        return {
            status: "signed_in",
            token: session.token,
            sessionExpiresAt: session.expiresAt,
            staff,
        };
    }

    public logout(actorId: string, sessionId: string): Promise<void> {
        return withTransaction(async (session) => {
            await this.sessions.revoke(sessionId, "logout", { session });
            await this.audit.record(
                {
                    event: "staff.logout",
                    actorId,
                    targetType: "staff",
                    targetId: actorId,
                    metadata: { sessionId },
                },
                { session },
            );
        });
    }

    public logoutAll(actorId: string): Promise<number> {
        return withTransaction(async (session) => {
            const revokedSessions = await this.sessions.revokeAllForStaff(actorId, "logout_all", {
                session,
            });
            await this.audit.record(
                {
                    event: "staff.logout_all_devices",
                    actorId,
                    targetType: "staff",
                    targetId: actorId,
                    metadata: { revokedSessions },
                },
                { session },
            );
            return revokedSessions;
        });
    }

    /** A failed sign-in changes no state, so an audit outage must not turn a 401 into a 500. */
    private async auditFailure(
        email: string,
        staff: StaffDoc | null,
        passwordMatches: boolean,
    ): Promise<void> {
        const reason = !staff
            ? "unknown_account"
            : !passwordMatches
              ? "wrong_password"
              : "account_not_active";
        try {
            await this.audit.record({
                event: "staff.login_failed",
                actorEmail: email,
                ...(staff && { targetType: "staff" as const, targetId: staff._id }),
                metadata: { reason },
            });
        } catch (err) {
            logger.error({ err }, "failed to write login_failed audit event");
        }
    }
}

export const staffAuthService = new StaffAuthService();
