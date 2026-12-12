import { Types } from "mongoose";
import { z } from "zod";
import { audit_categories } from "@shared/audit/audit.events.js";

const objectId = z.string().refine((value) => Types.ObjectId.isValid(value), "Invalid id");

export const audit_default_limit = 50;
export const audit_max_limit = 200;

export const auditQuerySchema = z.object({
    type: z.enum(audit_categories).optional(),
    actorId: objectId.optional(),
    targetId: objectId.optional(),
    limit: z.coerce.number().int().min(1).max(audit_max_limit).default(audit_default_limit),
    cursor: z.string().max(200).optional(),
});

export type AuditQuery = z.infer<typeof auditQuerySchema>;
