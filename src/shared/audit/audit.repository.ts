import type { QueryFilter, Types } from "mongoose";
import { BaseRepository } from "@repositories/base.repository.js";
import type { AuditEvent } from "@shared/audit/audit.events.js";
import { AuditEventModel, type AuditEventDoc } from "@shared/audit/audit.model.js";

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
            ...(query.before && {
                $or: [
                    { createdAt: { $lt: query.before.at } },
                    { createdAt: query.before.at, _id: { $lt: query.before.id } },
                ],
            }),
        };
        return AuditEventModel.find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .limit(query.limit + 1)
            .lean<AuditEventDoc[]>()
            .exec();
    }
}

export const auditRepository = new AuditRepository();
