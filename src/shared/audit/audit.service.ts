import { createHmac } from "node:crypto";
import { Types, type ClientSession } from "mongoose";
import { env } from "@config/env.js";
import { RequestContextStore } from "@middleware/request-context.middleware.js";
import {
    audit_event_metadata,
    categoryOf,
    type AuditEvent,
    type AuditTargetType,
} from "@shared/audit/audit.events.js";
import { auditRepository, type AuditRepository } from "@shared/audit/audit.repository.js";

export interface AuditInput {
    readonly event: AuditEvent;
    readonly actorId?: string | Types.ObjectId;
    /** Used only when there is no actor (a failed sign-in). Customer events store a keyed hash, staff events the address. */
    readonly actorEmail?: string;
    readonly targetType?: AuditTargetType;
    readonly targetId?: string | Types.ObjectId;
    readonly metadata?: Readonly<Record<string, unknown>>;
    /** AUDIT-03: `{ type, id, displaySnapshot }`. Sanitized through `cleanTargetSnapshot`. */
    readonly targetSnapshot?: Readonly<Record<string, unknown>>;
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

/**
 * AUDIT-03 (approved 2026-12-14): a target snapshot is a *minimal, immutable display* of the
 * target, never a copy of the record. Only these keys are stored, each truncated.
 */
export const target_snapshot_keys = ["reference", "title", "name", "company"] as const;
const max_snapshot_value_length = 120;

export const cleanTargetSnapshot = (
    snapshot: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> | undefined => {
    if (!snapshot) return undefined;

    const clean: Record<string, string> = {};
    for (const key of target_snapshot_keys) {
        const value = snapshot[key];
        if (typeof value === "string" && value.trim() !== "") {
            clean[key] = value.trim().slice(0, max_snapshot_value_length);
        }
    }
    return Object.keys(clean).length > 0 ? clean : undefined;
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

const dev_hash_key = "scopewise-development-audit-email-hash-key";

/** Keyed, case-insensitive, one-way. Support can hash an address to find its events; nobody can read one back. */
export const hashEmail = (email: string): string =>
    createHmac("sha256", env.AUDIT_EMAIL_HASH_KEY ?? dev_hash_key)
        .update(email.trim().toLowerCase())
        .digest("hex");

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
                ...(!hasActor &&
                    input.actorEmail &&
                    (categoryOf(input.event) === "customer"
                        ? { actorEmailHash: hashEmail(input.actorEmail) }
                        : { actorEmail: input.actorEmail })),
                ...(input.targetType && { targetType: input.targetType }),
                ...(input.targetId !== undefined && { targetId: toId(input.targetId) }),
                ...(cleanTargetSnapshot(input.targetSnapshot) && {
                    targetSnapshot: cleanTargetSnapshot(input.targetSnapshot),
                }),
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
