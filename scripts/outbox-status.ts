#!/usr/bin/env tsx
/**
 * Read-only outbox inspection CLI (M2-T10 operations tooling).
 *
 *   pnpm outbox:status                 # backlog, unhandled, dead letters
 *   pnpm outbox:status --limit 50      # more dead-letter rows (max 200)
 *   pnpm outbox:status --type user.verification_code.requested
 *
 * Reports, from the persisted `outbox_events` collection:
 *   - pending backlog (status=pending) grouped by registered event type;
 *   - total pending backlog;
 *   - pending rows whose type has no registered handler ("unhandled");
 *   - rows currently claimed by a worker (status=processing);
 *   - dead-letter counts (status=failed) grouped by type;
 *   - a bounded, newest-first list of dead-letter metadata.
 *
 * Strictly read-only by construction and by test:
 *   - no model is compiled here, so mongoose never builds indexes/collections
 *     as a side effect of connecting (see `outbox.constants.ts`);
 *   - the only database calls are `aggregate`, `find` and `countDocuments`;
 *   - no worker, service, mailer or scheduler module is imported, so nothing
 *     claims, releases, retries, replays, deletes or repairs an event.
 * `tests/db/outbox-status.db.test.ts` asserts this by spying on the driver's
 * write methods and diffing the collection before/after.
 *
 * Never printed: event payloads, recipients, user/aggregate ids, tokens, OTPs,
 * sealed secrets, raw request data, connection strings or environment values.
 * `lastError` is shown only through {@link sanitiseLastError}, which masks
 * emails/URLs/bearer material and truncates.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { connectDb, disconnectDb } from "@config/db.js";
import { registered_mail_event_types } from "@modules/notifications/mail-event-types.js";
import {
    outbox_collection,
    outbox_dead_letter_status,
    outbox_pending_status,
    outbox_processing_status,
} from "@shared/outbox/outbox.constants.js";

export const default_limit = 20;
export const max_limit = 200;
/** Upper bound on grouped "unhandled" type lines, so output stays readable. */
export const max_unhandled_types = 20;
/** Query budget: an ops probe must not hold a connection hostage. */
const query_time_ms = 5_000;

export const usage = `Usage: pnpm outbox:status [options]

Read-only snapshot of the transactional outbox. Never retries, replays,
deletes or repairs an event.

Options:
  --limit <n>    Maximum dead-letter rows to list (1-${max_limit}, default ${default_limit})
  --type <type>  Only report this registered event type
  --help, -h     Show this help

Exit codes:
  0  report printed
  1  database unavailable or query failed
  2  invalid arguments
`;

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

export interface OutboxStatusOptions {
    readonly limit: number;
    readonly type?: string;
}

export type ParsedOutboxStatusArgs =
    | { readonly kind: "help" }
    | { readonly kind: "error"; readonly message: string }
    | { readonly kind: "ok"; readonly options: OutboxStatusOptions };

const known_types = new Set<string>(registered_mail_event_types);

const positive_integer = (value: string): number | undefined => {
    if (!/^\d+$/.test(value)) return undefined;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
};

/**
 * Strict argument parser: unknown options, missing values, duplicate options,
 * stray positionals, out-of-range limits and unregistered types are rejected.
 * Only this tool's documented surface is accepted.
 */
export const parseOutboxStatusArgs = (argv: readonly string[]): ParsedOutboxStatusArgs => {
    let limit: number | undefined;
    let type: string | undefined;

    for (let index = 0; index < argv.length; index += 1) {
        const raw = argv[index];
        if (raw === undefined) break;

        if (raw === "--help" || raw === "-h") return { kind: "help" };

        const equals = raw.indexOf("=");
        const name = equals === -1 ? raw : raw.slice(0, equals);

        if (name !== "--limit" && name !== "--type") {
            return {
                kind: "error",
                message: raw.startsWith("-")
                    ? `unknown option "${name}"`
                    : `unexpected argument "${raw}"`,
            };
        }

        let value: string | undefined;
        if (equals !== -1) {
            value = raw.slice(equals + 1);
        } else {
            const next = argv[index + 1];
            if (next === undefined || next.startsWith("--")) {
                return { kind: "error", message: `option "${name}" requires a value` };
            }
            value = next;
            index += 1;
        }

        if (value === undefined || value.length === 0) {
            return { kind: "error", message: `option "${name}" requires a value` };
        }

        if (name === "--limit") {
            if (limit !== undefined) return { kind: "error", message: "--limit may be given once" };
            const parsed = positive_integer(value);
            if (parsed === undefined || parsed < 1) {
                return {
                    kind: "error",
                    message: `--limit must be a whole number between 1 and ${max_limit}`,
                };
            }
            if (parsed > max_limit) {
                return { kind: "error", message: `--limit must not exceed ${max_limit}` };
            }
            limit = parsed;
            continue;
        }

        if (type !== undefined) return { kind: "error", message: "--type may be given once" };
        if (!known_types.has(value)) {
            return {
                kind: "error",
                message:
                    `--type "${value}" is not a registered event type. ` +
                    `Known types:\n  ${registered_mail_event_types.join("\n  ")}`,
            };
        }
        type = value;
    }

    return {
        kind: "ok",
        options: { limit: limit ?? default_limit, ...(type !== undefined && { type }) },
    };
};

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export interface OutboxTypeCount {
    readonly type: string;
    readonly count: number;
}

export interface OutboxDeadLetterPreview {
    readonly type: string;
    readonly status: string;
    readonly attempts: number;
    readonly createdAt: string;
    readonly updatedAt: string;
    /** Sanitised: emails/URLs/bearer material masked, truncated. */
    readonly lastError: string | null;
}

export interface OutboxStatusReport {
    readonly generatedAt: string;
    readonly filter: { readonly type: string | null };
    readonly registeredTypes: readonly string[];
    readonly pending: {
        /** Every pending row matching the filter, including unhandled types. */
        readonly total: number;
        /** Registered types (zeros included), sorted by type. */
        readonly byType: readonly OutboxTypeCount[];
        /** Pending rows whose type has no registered handler. */
        readonly unhandled: number;
        readonly unhandledByType: readonly OutboxTypeCount[];
    };
    /** Rows a worker holds a claim on right now (informational, status=processing). */
    readonly processingTotal: number;
    readonly deadLetters: {
        readonly total: number;
        readonly byType: readonly OutboxTypeCount[];
        readonly preview: readonly OutboxDeadLetterPreview[];
        readonly limit: number;
        /** True when more dead-letter rows exist than were listed. */
        readonly truncated: boolean;
    };
}

interface OutboxCountRow {
    readonly _id: string;
    readonly count: number;
}

interface OutboxDeadLetterDoc {
    readonly type?: unknown;
    readonly status?: unknown;
    readonly attempts?: unknown;
    readonly createdAt?: unknown;
    readonly updatedAt?: unknown;
    readonly lastError?: unknown;
}

/**
 * The narrow slice of the native driver collection this tool may use. No
 * insert/update/delete/findOneAndUpdate exists on the type, so a future edit
 * that tries to write must at least fail type-checking.
 */
interface ReadOnlyOutboxCollection {
    aggregate<T>(
        pipeline: Record<string, unknown>[],
        options?: { maxTimeMS?: number },
    ): {
        toArray(): Promise<T[]>;
    };
    find(
        filter: Record<string, unknown>,
        options?: {
            projection?: Record<string, 0 | 1>;
            limit?: number;
            sort?: Record<string, 1 | -1>;
            maxTimeMS?: number;
        },
    ): { toArray(): Promise<OutboxDeadLetterDoc[]> };
    countDocuments(
        filter: Record<string, unknown>,
        options?: { maxTimeMS?: number },
    ): Promise<number>;
}

const getOutboxCollection = (): ReadOnlyOutboxCollection =>
    mongoose.connection.collection(outbox_collection) as unknown as ReadOnlyOutboxCollection;

/** Grouped counts for one persisted status, deterministically ordered by type. */
const countByType = async (
    collection: ReadOnlyOutboxCollection,
    status: string,
    filterType?: string,
): Promise<OutboxTypeCount[]> => {
    const match: Record<string, unknown> = { status };
    if (filterType !== undefined) match.type = filterType;

    const rows = await collection
        .aggregate<OutboxCountRow>(
            [
                { $match: match },
                { $group: { _id: "$type", count: { $sum: 1 } } },
                { $sort: { _id: 1 } },
            ],
            { maxTimeMS: query_time_ms },
        )
        .toArray();

    // Defensive coercion: a malformed document must never break the report.
    return rows
        .filter((row) => typeof row._id === "string" && typeof row.count === "number")
        .map((row) => ({ type: row._id, count: row.count }));
};

const sum = (rows: readonly OutboxTypeCount[]): number =>
    rows.reduce((total, row) => total + row.count, 0);

export const collectOutboxStatus = async (
    options: OutboxStatusOptions,
): Promise<OutboxStatusReport> => {
    const collection = getOutboxCollection();
    const filterType = options.type;

    const pendingCounts = await countByType(collection, outbox_pending_status, filterType);
    const registered = new Set<string>(registered_mail_event_types);

    const pendingMap = new Map(pendingCounts.map((row) => [row.type, row.count]));
    const pendingByType: OutboxTypeCount[] = [...registered_mail_event_types]
        .filter((type) => filterType === undefined || type === filterType)
        .sort()
        .map((type) => ({ type, count: pendingMap.get(type) ?? 0 }));

    const unhandledByType = pendingCounts.filter((row) => !registered.has(row.type));
    const pendingTotal = sum(pendingCounts);

    const processingTotal = await collection.countDocuments(
        {
            status: outbox_processing_status,
            ...(filterType !== undefined && { type: filterType }),
        },
        { maxTimeMS: query_time_ms },
    );

    const deadLetterByType = await countByType(collection, outbox_dead_letter_status, filterType);
    const deadLetterTotal = sum(deadLetterByType);

    // Fetch one extra row to report truncation without a second count query.
    const rawPreview = await collection
        .find(
            {
                status: outbox_dead_letter_status,
                ...(filterType !== undefined && { type: filterType }),
            },
            {
                projection: {
                    _id: 0,
                    type: 1,
                    status: 1,
                    attempts: 1,
                    createdAt: 1,
                    updatedAt: 1,
                    lastError: 1,
                },
                sort: { updatedAt: -1, _id: -1 },
                limit: options.limit + 1,
                maxTimeMS: query_time_ms,
            },
        )
        .toArray();

    const preview = rawPreview.slice(0, options.limit).map((row) => mapDeadLetterPreview(row));

    return {
        generatedAt: new Date().toISOString(),
        filter: { type: filterType ?? null },
        registeredTypes: registered_mail_event_types,
        pending: {
            total: pendingTotal,
            byType: pendingByType,
            unhandled: sum(unhandledByType),
            unhandledByType: unhandledByType.slice(0, max_unhandled_types),
        },
        processingTotal,
        deadLetters: {
            total: deadLetterTotal,
            byType: deadLetterByType,
            preview,
            limit: options.limit,
            truncated: rawPreview.length > options.limit,
        },
    };
};

const asIso = (value: unknown): string => {
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
    if (typeof value === "string" && value.length > 0) return value;
    return "unknown";
};

const asCount = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;

const mapDeadLetterPreview = (row: OutboxDeadLetterDoc): OutboxDeadLetterPreview => ({
    type: typeof row.type === "string" ? row.type : "unknown",
    status: typeof row.status === "string" ? row.status : outbox_dead_letter_status,
    attempts: asCount(row.attempts),
    createdAt: asIso(row.createdAt),
    updatedAt: asIso(row.updatedAt),
    lastError: sanitiseLastError(row.lastError),
});

/**
 * `lastError` is written by the worker from an error message (payloads are
 * never interpolated), but provider messages are third-party text. Mask
 * anything credential- or person-shaped and collapse to one bounded line.
 */
export const sanitiseLastError = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;

    const masked = trimmed
        .replace(/\s+/g, " ")
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted-email]")
        .replace(/https?:\/\/[^\s]+/gi, "[redacted-url]")
        .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
        // key=value fragments (the shapes providers put in their messages).
        .replace(
            /\b(token|secret|password|passwd|otp|apikey|api_key|accesskey|signature|sig|key|authorization|cookie)=([^\s&,;]+)/gi,
            "$1=[redacted]",
        )
        .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[redacted]");

    return masked.length > 200 ? `${masked.slice(0, 197)}...` : masked;
};

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const renderTypeCounts = (rows: readonly OutboxTypeCount[], indent = "  "): string[] => {
    if (rows.length === 0) return [`${indent}(none)`];
    const width = Math.max(...rows.map((row) => row.type.length));
    return rows.map((row) => `${indent}${row.type.padEnd(width)}  ${row.count}`);
};

export const renderOutboxStatus = (report: OutboxStatusReport): string => {
    const lines: string[] = [];
    const filter = report.filter.type;

    lines.push(`outbox status (read-only) generated ${report.generatedAt}`);
    lines.push(`filter: ${filter === null ? "none" : `type=${filter}`}`);
    lines.push(`registered event types: ${report.registeredTypes.length}`);
    lines.push("");

    lines.push(`Pending backlog (status=${outbox_pending_status}): ${report.pending.total}`);
    const registeredRows = report.pending.byType;
    if (registeredRows.length === 0) {
        lines.push("  (no registered event type matches this filter)");
    } else {
        lines.push(...renderTypeCounts(registeredRows));
    }
    lines.push("");

    lines.push(`Unhandled pending (no registered handler): ${report.pending.unhandled}`);
    if (report.pending.unhandled > 0) {
        lines.push(...renderTypeCounts(report.pending.unhandledByType));
        if (report.pending.unhandled > sum(report.pending.unhandledByType)) {
            lines.push(`  ... ${report.pending.unhandled} total across more types`);
        }
        lines.push("  these events have no handler and stay pending; do not delete them");
    } else {
        lines.push("  (none)");
    }
    lines.push("");

    lines.push(`Processing (status=${outbox_processing_status}): ${report.processingTotal}`);
    lines.push("");

    lines.push(`Dead letters (status=${outbox_dead_letter_status}): ${report.deadLetters.total}`);
    if (report.deadLetters.byType.length === 0) {
        lines.push("  (none)");
    } else {
        lines.push(...renderTypeCounts(report.deadLetters.byType));
    }
    lines.push("");

    const shown = report.deadLetters.preview.length;
    lines.push(
        `Recent dead letters (limit=${report.deadLetters.limit}, showing ${shown}` +
            `${report.deadLetters.truncated ? ", more exist" : ""}):`,
    );
    if (shown === 0) {
        lines.push("  (none)");
    } else {
        for (const row of report.deadLetters.preview) {
            lines.push(
                `  - type=${row.type} status=${row.status} attempts=${row.attempts} ` +
                    `created=${row.createdAt} updated=${row.updatedAt}`,
            );
            lines.push(`    last error: ${row.lastError ?? "(not recorded)"}`);
        }
    }
    lines.push("");
    lines.push("Read-only report. This tool never retries, replays, deletes or repairs events.");

    return lines.join("\n");
};

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export interface OutboxStatusRuntime {
    readonly connect: () => Promise<void>;
    readonly disconnect: () => Promise<void>;
    readonly collect: (options: OutboxStatusOptions) => Promise<OutboxStatusReport>;
    readonly write: (line: string) => void;
    readonly writeError: (line: string) => void;
}

const defaultRuntime: OutboxStatusRuntime = {
    connect: connectDb,
    disconnect: disconnectDb,
    collect: collectOutboxStatus,
    write: (line) => console.log(line),
    writeError: (line) => console.error(line),
};

const database_error_message =
    "outbox-status: cannot read the outbox - database unavailable or query failed.\n" +
    "Check that MONGODB_URI is configured for this environment and that the database is reachable.\n" +
    "No connection string or credential is printed by this tool.";

/** Testable entry point: returns an exit code, never calls `process.exit`. */
export const main = async (
    argv: readonly string[],
    overrides: Partial<OutboxStatusRuntime> = {},
): Promise<number> => {
    const runtime: OutboxStatusRuntime = { ...defaultRuntime, ...overrides };
    const parsed = parseOutboxStatusArgs(argv);

    if (parsed.kind === "help") {
        runtime.write(usage.trimEnd());
        return 0;
    }
    if (parsed.kind === "error") {
        runtime.writeError(`outbox-status: ${parsed.message}`);
        runtime.writeError("");
        runtime.writeError(usage.trimEnd());
        return 2;
    }

    try {
        await runtime.connect();
        const report = await runtime.collect(parsed.options);
        runtime.write(renderOutboxStatus(report));
        return 0;
    } catch {
        // Deliberately swallow the driver error text: it can contain hosts,
        // URIs or credentials. The message above is the operational signal.
        runtime.writeError(database_error_message);
        return 1;
    } finally {
        await runtime.disconnect().catch(() => undefined);
    }
};

const invokedDirectly = (): boolean => {
    const entry = process.argv[1];
    if (entry === undefined) return false;
    try {
        return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
};

if (invokedDirectly()) {
    void main(process.argv.slice(2)).then((code) => process.exit(code));
}
