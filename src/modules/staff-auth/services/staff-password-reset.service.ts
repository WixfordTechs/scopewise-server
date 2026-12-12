import { withTransaction } from "@shared/database/transaction.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { logger } from "@utils/logger.js";
import {
    password_reset_cooldown_ms,
    password_reset_token_ttl_ms,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import {
    staffRepository,
    type StaffRepository,
} from "@modules/staff-auth/repositories/staff.repository.js";
import {
    staffTokenRepository,
    type StaffTokenRepository,
} from "@modules/staff-auth/repositories/staff-token.repository.js";
import {
    loginThrottle,
    type LoginThrottleService,
} from "@modules/staff-auth/services/login-throttle.service.js";
import { hashPassword } from "@modules/staff-auth/services/password.service.js";
import { invalidTokenError } from "@modules/staff-auth/services/staff-invitation.service.js";
import { normalizeEmail } from "@modules/staff-auth/services/staff-email.policy.js";
import {
    staffMailService,
    type StaffMailService,
} from "@modules/staff-auth/services/staff-mail.service.js";
import {
    staffSessionService,
    type StaffSessionService,
} from "@modules/staff-auth/services/staff-session.service.js";
import { hashToken, issueToken } from "@modules/staff-auth/services/token.service.js";

export class StaffPasswordResetService {
    constructor(
        private readonly staff: StaffRepository = staffRepository,
        private readonly tokens: StaffTokenRepository = staffTokenRepository,
        private readonly sessions: StaffSessionService = staffSessionService,
        private readonly mail: StaffMailService = staffMailService,
        private readonly throttle: LoginThrottleService = loginThrottle,
        private readonly audit: AuditService = auditService,
    ) {}

    /** Always resolves the same way, so the response never reveals whether the email exists. */
    public async request(rawEmail: string, now = new Date()): Promise<void> {
        const email = normalizeEmail(rawEmail);
        const staff = await this.staff.findByEmail(email);
        if (staff?.status !== "active") return;

        const latest = await this.tokens.findLatestForStaff(staff._id, "password_reset");
        if (latest && now.getTime() - latest.createdAt.getTime() < password_reset_cooldown_ms) {
            return;
        }

        const { token, tokenHash } = issueToken();
        await withTransaction(async (session) => {
            await this.tokens.deleteForStaff(staff._id, "password_reset", { session });
            await this.tokens.create(
                {
                    staffId: staff._id,
                    purpose: "password_reset",
                    tokenHash,
                    expiresAt: new Date(now.getTime() + password_reset_token_ttl_ms),
                },
                { session },
            );
            await this.audit.record(
                {
                    event: "staff.password_reset_requested",
                    targetType: "staff",
                    targetId: staff._id,
                },
                { session },
            );
        });

        void this.mail.sendPasswordReset({ to: staff.email, token }).catch((err: unknown) => {
            logger.error({ err }, "password reset email failed");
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
        const staff = token ? await this.staff.findById(token.staffId) : null;
        if (!token || staff?.status !== "active") throw invalidTokenError();

        const passwordHash = await hashPassword(input.password);
        await withTransaction(async (session) => {
            if (!(await this.tokens.markUsed(token._id, { session }))) throw invalidTokenError();

            const { modifiedCount } = await this.staff.updateMany(
                { _id: staff._id, status: "active" },
                { $set: { passwordHash, passwordChangedAt: new Date() } },
                { session },
            );
            if (modifiedCount !== 1) throw invalidTokenError();

            const revokedSessions = await this.sessions.revokeAllForStaff(
                staff._id,
                "password_reset",
                { session },
            );
            await this.audit.record(
                {
                    event: "staff.password_reset_completed",
                    actorId: staff._id,
                    targetType: "staff",
                    targetId: staff._id,
                    metadata: { revokedSessions },
                },
                { session },
            );
        });
        await this.throttle.reset(this.throttle.keyFor(staff.email));
    }
}

export const staffPasswordResetService = new StaffPasswordResetService();
