import { Types } from "mongoose";
import {
    categoryOf,
    eventsInCategory,
    type AuditCategory,
    type AuditEvent,
} from "@shared/audit/audit.events.js";
import type { AuditEventDoc } from "@shared/audit/audit.model.js";
import { auditRepository, type AuditRepository } from "@shared/audit/audit.repository.js";
import { BadRequestError } from "@shared/errors/app.error.js";
import { decodeCursor, encodeCursor } from "@shared/http/pagination.js";
import {
    staffRepository,
    type StaffRepository,
} from "@modules/staff-auth/repositories/staff.repository.js";
import {
    userRepository,
    type UserRepository,
} from "@modules/user-auth/repositories/user.repository.js";

export interface AuditPerson {
    readonly id: string | null;
    readonly name: string | null;
    readonly email: string | null;
}

export interface AuditEntry {
    readonly id: string;
    readonly at: Date;
    readonly event: AuditEvent;
    readonly category: AuditCategory;
    readonly actor: AuditPerson | null;
    readonly target: (AuditPerson & { readonly type: string }) | null;
    readonly ip: string | null;
    readonly userAgent: string | null;
    readonly requestId: string | null;
    readonly metadata: Record<string, unknown>;
}

export interface AuditPageResult {
    readonly items: AuditEntry[];
    readonly hasNext: boolean;
    readonly cursor: string | null;
}

const audit_cursor_keys = ["t", "i"] as const;

/** Cursor of the audit list: the row's timestamp plus its id (same bytes as before). */
const encodeAuditCursor = (row: AuditEventDoc): string =>
    encodeCursor({ t: row.createdAt.getTime(), i: row._id.toString() });

const decodeAuditCursor = (raw: string): { at: Date; id: Types.ObjectId } => {
    const decoded = decodeCursor(raw, audit_cursor_keys);
    if (typeof decoded.t !== "number" || typeof decoded.i !== "string") {
        throw new BadRequestError("Invalid cursor");
    }
    if (!Types.ObjectId.isValid(decoded.i)) throw new BadRequestError("Invalid cursor");
    return { at: new Date(decoded.t), id: new Types.ObjectId(decoded.i) };
};

export class StaffAuditService {
    constructor(
        private readonly audit: AuditRepository = auditRepository,
        private readonly staff: StaffRepository = staffRepository,
        private readonly users: UserRepository = userRepository,
    ) {}

    public async list(query: {
        readonly type?: AuditCategory | undefined;
        readonly actorId?: string | undefined;
        readonly targetId?: string | undefined;
        readonly limit: number;
        readonly cursor?: string | undefined;
    }): Promise<AuditPageResult> {
        const rows = await this.audit.page({
            ...(query.type && { events: eventsInCategory(query.type) }),
            ...(query.actorId && { actorId: new Types.ObjectId(query.actorId) }),
            ...(query.targetId && { targetId: new Types.ObjectId(query.targetId) }),
            ...(query.cursor && { before: decodeAuditCursor(query.cursor) }),
            limit: query.limit,
        });

        const hasNext = rows.length > query.limit;
        const page = hasNext ? rows.slice(0, query.limit) : rows;
        const people = await this.peopleFor(page);

        return {
            items: page.map((row) => this.toEntry(row, people)),
            hasNext,
            cursor: hasNext && page.length > 0 ? encodeAuditCursor(page[page.length - 1]!) : null,
        };
    }

    private async peopleFor(rows: readonly AuditEventDoc[]): Promise<Map<string, AuditPerson>> {
        const ids = new Set<string>();
        for (const row of rows) {
            if (row.actorId) ids.add(row.actorId.toString());
            if (row.targetId) ids.add(row.targetId.toString());
        }
        if (ids.size === 0) return new Map();

        const filter = { _id: { $in: [...ids].map((id) => new Types.ObjectId(id)) } };
        const [staff, customers] = await Promise.all([
            this.staff.findMany(filter, { limit: 1_000 }),
            this.users.findMany(filter, { limit: 1_000 }),
        ]);
        return new Map(
            [...staff, ...customers].map((person) => [
                person._id.toString(),
                { id: person._id.toString(), name: person.name ?? null, email: person.email },
            ]),
        );
    }

    private toEntry(row: AuditEventDoc, people: ReadonlyMap<string, AuditPerson>): AuditEntry {
        const unknown = (id: Types.ObjectId): AuditPerson => ({
            id: id.toString(),
            name: null,
            email: null,
        });
        const actor: AuditPerson | null = row.actorId
            ? (people.get(row.actorId.toString()) ?? unknown(row.actorId))
            : row.actorEmail
              ? { id: null, name: null, email: row.actorEmail }
              : row.actorEmailHash
                ? { id: null, name: null, email: null }
                : null;

        return {
            id: row._id.toString(),
            at: row.createdAt,
            event: row.event,
            category: categoryOf(row.event),
            actor,
            target:
                row.targetId && row.targetType
                    ? {
                          type: row.targetType,
                          ...(people.get(row.targetId.toString()) ?? unknown(row.targetId)),
                      }
                    : null,
            ip: row.ip ?? null,
            userAgent: row.userAgent ?? null,
            requestId: row.requestId ?? null,
            metadata: row.metadata,
        };
    }
}

export const staffAuditService = new StaffAuditService();
