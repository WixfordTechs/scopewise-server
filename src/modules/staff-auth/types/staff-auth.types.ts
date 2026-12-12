import type {
    StaffPermission,
    StaffRole,
} from "@modules/staff-auth/constants/staff-auth.constants.js";

export interface StaffClientInfo {
    readonly ip: string;
    readonly userAgent?: string;
}

export interface AuthenticatedStaff {
    readonly id: string;
    readonly email: string;
    readonly name?: string;
    readonly role: StaffRole;
    readonly permissions: readonly StaffPermission[];
    readonly sessionId: string;
    readonly sessionIdleMinutes: number;
    readonly twoFactorEnabled: boolean;
    readonly sessionExpiresAt: Date;
    readonly idleExpiresAt: Date;
}

declare global {
    // eslint-disable-next-line @typescript-eslint/no-namespace
    namespace Express {
        interface Request {
            staffClient?: StaffClientInfo;
            staff?: AuthenticatedStaff;
        }
    }
}
