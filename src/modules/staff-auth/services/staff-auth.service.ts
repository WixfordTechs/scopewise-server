import { UnauthorizedError } from "@shared/errors/app.error.js";
import { ErrorCode } from "@shared/errors/app.error.js";
import type { StaffDoc } from "@modules/staff-auth/models/staff.model.js";
import {
    staffRepository,
    type StaffRepository,
} from "@modules/staff-auth/repositories/staff.repository.js";
import {
    loginThrottle,
    type LoginThrottleService,
} from "@modules/staff-auth/services/login-throttle.service.js";
import {
    verifyAgainstDummy,
    verifyPassword,
} from "@modules/staff-auth/services/password.service.js";
import { normalizeEmail } from "@modules/staff-auth/services/staff-email.policy.js";
import {
    staffSessionService,
    type StaffSessionService,
} from "@modules/staff-auth/services/staff-session.service.js";
import type { StaffClientInfo } from "@modules/staff-auth/types/staff-auth.types.js";

export interface LoginResult {
    readonly token: string;
    readonly sessionExpiresAt: Date;
    readonly staff: StaffDoc;
}

const invalidCredentials = (): UnauthorizedError =>
    new UnauthorizedError("Invalid email or password", { code: ErrorCode.INVALID_CREDENTIALS });

export class StaffAuthService {
    constructor(
        private readonly staff: StaffRepository = staffRepository,
        private readonly sessions: StaffSessionService = staffSessionService,
        private readonly throttle: LoginThrottleService = loginThrottle,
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
            throw invalidCredentials();
        }

        await this.throttle.reset(key);
        await this.staff.updateById(staff._id, { $set: { lastLoginAt: new Date() } });
        const session = await this.sessions.create(staff, client);

        return { token: session.token, sessionExpiresAt: session.expiresAt, staff };
    }

    public logout(sessionId: string): Promise<void> {
        return this.sessions.revoke(sessionId, "logout");
    }

    public logoutAll(staffId: string): Promise<number> {
        return this.sessions.revokeAllForStaff(staffId, "logout_all");
    }
}

export const staffAuthService = new StaffAuthService();
