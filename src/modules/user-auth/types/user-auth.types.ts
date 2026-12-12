import type { UserRole } from "@modules/user-auth/constants/user-auth.constants.js";

export interface UserClientInfo {
    readonly ip: string;
    readonly userAgent?: string;
}

export interface AuthenticatedUser {
    readonly id: string;
    readonly email: string;
    readonly name: string;
    readonly roles: readonly UserRole[];
    readonly sessionId: string;
    readonly persistent: boolean;
    readonly sessionExpiresAt: Date;
    readonly idleExpiresAt: Date;
}

declare global {
    // eslint-disable-next-line @typescript-eslint/no-namespace
    namespace Express {
        interface Request {
            customerClient?: UserClientInfo;
            customer?: AuthenticatedUser;
        }
    }
}
