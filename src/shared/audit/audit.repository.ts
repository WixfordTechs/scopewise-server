import { BaseRepository } from "@repositories/base.repository.js";
import { AuditEventModel, type AuditEventDoc } from "@shared/audit/audit.model.js";

export class AuditRepository extends BaseRepository<AuditEventDoc> {
    constructor() {
        super(AuditEventModel);
    }
}

export const auditRepository = new AuditRepository();
