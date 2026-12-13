import type { QueryFilter, Types } from "mongoose";
import { BaseRepository } from "@repositories/base.repository.js";
import type { AuditEvent } from "@shared/audit/audit.events.js";
import { AuditEventModel, type AuditEventDoc } from "@shared/audit/audit.model.js";
import { seekCondition, sortWithTiebreaker } from "@shared/http/pagination.js";

export interface AuditCursor {
    readonly at: Date;
    readonly id: Types.ObjectId;
}

export interface AuditPageQuery {
    readonly events?: readonly AuditEvent[];
    readonly actorId?: Types.ObjectId;
    readonly targetId?: Types.ObjectId;
    readonly before?: AuditCursor;
    readonly limit: number;
}

export class AuditRepository extends BaseRepository<AuditEventDoc> {
    constructor() {
        super(AuditEventModel);
    }

    /** Newest first. Returns one extra row so the caller can tell whether another page exists. */
    public async page(query: AuditPageQuery): Promise<AuditEventDoc[]> {
        const filter: QueryFilter<AuditEventDoc> = {
            ...(query.events && { event: { $in: query.events } }),
            ...(query.actorId && { actorId: query.actorId }),
            ...(query.targetId && { targetId: query.targetId }),
            ...(query.before &&
                seekCondition({
                    field: "createdAt",
                    direction: "desc",
                    value: query.before.at,
                    id: query.before.id,
                })),
        };
        return AuditEventModel.find(filter)
            .sort(sortWithTiebreaker("createdAt", "desc"))
            .limit(query.limit + 1)
            .lean<AuditEventDoc[]>()
            .exec();
    }
}

export const auditRepository = new AuditRepository();
