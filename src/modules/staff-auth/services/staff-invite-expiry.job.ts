import { withTransaction } from "@shared/database/transaction.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import type { JobDefinition } from "@shared/jobs/job.types.js";
import {
    staffRepository,
    type StaffRepository,
} from "@modules/staff-auth/repositories/staff.repository.js";
import {
    staffTokenRepository,
    type StaffTokenRepository,
} from "@modules/staff-auth/repositories/staff-token.repository.js";

const sweep_interval_ms = 15 * 60_000;

export class StaffInviteExpiryService {
    constructor(
        private readonly tokens: StaffTokenRepository = staffTokenRepository,
        private readonly staff: StaffRepository = staffRepository,
        private readonly audit: AuditService = auditService,
    ) {}

    /** Writes one `invite_expired` event per lapsed, unaccepted invitation. Returns how many. */
    public async sweep(now = new Date(), signal?: AbortSignal): Promise<number> {
        const expired = await this.tokens.findUnauditedExpiredInvites(now);
        let recorded = 0;

        for (const token of expired) {
            if (signal?.aborted) break;
            const done = await withTransaction(async (session) => {
                if (!(await this.tokens.markExpiryAudited(token._id, { session }))) return false;
                const staff = await this.staff.findById(token.staffId, undefined, { session });
                if (staff?.status !== "invited") return false;

                await this.audit.record(
                    {
                        event: "staff.invite_expired",
                        targetType: "staff",
                        targetId: staff._id,
                        metadata: { role: staff.role },
                    },
                    { session },
                );
                return true;
            });
            if (done) recorded += 1;
        }
        return recorded;
    }
}

export const staffInviteExpiry = new StaffInviteExpiryService();

export const staffInviteExpiryJob: JobDefinition = {
    name: "staff-invite-expiry",
    intervalMs: sweep_interval_ms,
    run: async ({ signal }) => {
        await staffInviteExpiry.sweep(new Date(), signal);
    },
};
