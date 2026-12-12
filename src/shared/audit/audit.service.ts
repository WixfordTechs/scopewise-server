import { Types, type ClientSession } from "mongoose";
import { RequestContextStore } from "@middleware/request-context.middleware.js";
import {
    audit_event_metadata,
    type AuditEvent,
    type AuditTargetType,
} from "@shared/audit/audit.events.js";
import { auditRepository, type AuditRepository } from "@shared/audit/audit.repository.js";

export interface AuditInput {
    readonly event: AuditEvent;
    readonly actorId?: string | Types.ObjectId;
    /** Stored only when there is no actor (e.g. a failed sign-in), in plain text. */
    readonly actorEmail?: string;
    readonly targetType?: AuditTargetType;
    readonly targetId?: string | Types.ObjectId;
    readonly metadata?: Readonly<Record<string, unknown>>;
}

const max_text_length = 200;
const max_list_items = 20;

const cleanValue = (value: unknown): unknown => {
    if (typeof value === "string") return value.slice(0, max_text_length);
    if (typeof value === "number" || typeof value === "boolean") return value;
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        return value.slice(0, max_list_items).map((v) => v.slice(0, max_text_length));
    }
    return undefined;
};

/** Keeps only the keys allowed for the event, with primitive values. */
export const sanitizeMetadata = (
    event: AuditEvent,
    metadata: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> => {
    const allowed: readonly string[] = audit_event_metadata[event];
    const clean: Record<string, unknown> = {};
    for (const key of allowed) {
        const value = cleanValue(metadata[key]);
        if (value !== undefined) clean[key] = value;
    }
    return clean;
};

const toId = (id: string | Types.ObjectId): Types.ObjectId =>
    typeof id === "string" ? new Types.ObjectId(id) : id;

export class AuditService {
    constructor(private readonly repository: AuditRepository = auditRepository) {}

    /** Pass the active `session` so the event commits or aborts with the change it records. */
    public async record(
        input: AuditInput,
        options: { session?: ClientSession } = {},
    ): Promise<void> {
        const context = RequestContextStore.get();
        const hasActor = input.actorId !== undefined;

        await this.repository.create(
            {
                event: input.event,
                ...(hasActor && { actorId: toId(input.actorId) }),
                ...(!hasActor && input.actorEmail && { actorEmail: input.actorEmail }),
                ...(input.targetType && { targetType: input.targetType }),
                ...(input.targetId !== undefined && { targetId: toId(input.targetId) }),
                ...(context?.client?.ip && { ip: context.client.ip }),
                ...(context?.client?.userAgent && { userAgent: context.client.userAgent }),
                ...(context?.requestId && { requestId: context.requestId }),
                metadata: sanitizeMetadata(input.event, input.metadata),
            },
            options,
        );
    }
}

export const auditService = new AuditService();
