import { createHash } from "node:crypto";
import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    ConflictError,
    InvalidIdError,
    NotFoundError,
    ValidationError,
} from "@shared/errors/app.error.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import {
    demo_simulated_label,
    statement_row_states,
    type StatementRowState,
} from "@modules/money/money.constants.js";
import { PaymentIntentModel } from "@modules/money/models/payment-intent.model.js";
import {
    StatementImportModel,
    StatementRowModel,
    type StatementImportDoc,
    type StatementRowDoc,
} from "@modules/money/models/statement-import.model.js";

const oid = (value: string, what: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError(`${what} is not a valid id.`);
    return new Types.ObjectId(value);
};

/**
 * The provider-neutral statement contract.
 *
 * No real ShurjoPay statement format is claimed or parsed here — the provider is not chosen (X-FIN-01) and no
 * published machine-readable statement format exists. This contract is what a future adapter must emit, so a
 * real partner's export is a mapping problem and not a rewrite. Development uses synthetic Sandbox fixtures
 * marked `synthetic`.
 */
export const statement_columns = [
    "provider_ref",
    "order_id",
    "amount_minor",
    "currency",
    "status",
    "occurred_at",
] as const;

const max_rows = 2000;
const max_bytes = 512 * 1024;

/** Minimal RFC-4180 CSV reader: comma separated, double-quoted fields, CRLF or LF, no embedded newlines. */
export const parseCsv = (body: string): string[][] => {
    const rows: string[][] = [];
    for (const raw of body.split(/\r?\n/)) {
        const line = raw.trimEnd();
        if (line === "") continue;
        const cells: string[] = [];
        let cell = "";
        let quoted = false;
        for (let i = 0; i < line.length; i += 1) {
            const ch = line[i];
            if (quoted) {
                if (ch === '"') {
                    if (line[i + 1] === '"') {
                        cell += '"';
                        i += 1;
                    } else {
                        quoted = false;
                    }
                } else {
                    cell += ch;
                }
            } else if (ch === '"') {
                quoted = true;
            } else if (ch === ",") {
                cells.push(cell);
                cell = "";
            } else {
                cell += ch;
            }
        }
        cells.push(cell);
        rows.push(cells.map((c) => c.trim()));
    }
    return rows;
};

export interface StatementRowView {
    readonly id: string;
    readonly line: number;
    readonly providerRef: string;
    readonly orderId: string;
    readonly amountMinor: number | null;
    readonly currency: string;
    readonly providerStatus: string;
    readonly occurredAt: string | null;
    readonly state: StatementRowState;
    readonly reason: string | null;
    readonly paymentIntentId: string | null;
    readonly review: { note: string; at: string } | null;
}

export interface StatementImportView {
    readonly id: string;
    readonly fileName: string;
    readonly provider: string;
    readonly environment: "sandbox" | "live";
    readonly synthetic: boolean;
    readonly simulation: string | null;
    readonly totalRows: number;
    readonly rowCounts: Readonly<Record<string, number>>;
    readonly matchedMinor: number;
    readonly unmatchedMinor: number;
    readonly mismatchMinor: number;
    readonly rejected: boolean;
    readonly rejectionReason: string | null;
    readonly createdAt: string;
}

const rowView = (row: StatementRowDoc): StatementRowView => ({
    id: row._id.toString(),
    line: row.line,
    providerRef: row.providerRef,
    orderId: row.orderId,
    amountMinor: row.amountMinor,
    currency: row.currency,
    providerStatus: row.providerStatus,
    occurredAt: row.occurredAt?.toISOString() ?? null,
    state: row.state,
    reason: row.reason,
    paymentIntentId: row.paymentIntentId?.toString() ?? null,
    review: row.review ? { note: row.review.note, at: row.review.at.toISOString() } : null,
});

const importView = (row: StatementImportDoc): StatementImportView => ({
    id: row._id.toString(),
    fileName: row.fileName,
    provider: row.provider,
    environment: row.environment,
    synthetic: row.synthetic,
    simulation: row.simulation,
    totalRows: row.totalRows,
    rowCounts: row.rowCounts ?? {},
    matchedMinor: row.matchedMinor,
    unmatchedMinor: row.unmatchedMinor,
    mismatchMinor: row.mismatchMinor,
    rejected: row.rejected,
    rejectionReason: row.rejectionReason,
    createdAt: row.createdAt.toISOString(),
});

interface ParsedRow {
    line: number;
    providerRef: string;
    orderId: string;
    amountMinor: number | null;
    currency: string;
    providerStatus: string;
    occurredAt: Date | null;
    invalid: string | null;
}

const parseRows = (cells: string[][]): ParsedRow[] =>
    cells.map((row, index) => {
        const [providerRef = "", orderId = "", amount = "", currency = "", status = "", at = ""] =
            row;
        const amountMinor = /^-?\d+$/.test(amount) ? Number(amount) : null;
        const occurredAt =
            /^\d{4}-\d{2}-\d{2}/.test(at) && !Number.isNaN(Date.parse(at)) ? new Date(at) : null;
        let invalid: string | null = null;
        if (providerRef === "" || providerRef.length > 160) invalid = "provider_ref_invalid";
        else if (amountMinor === null || amountMinor < 0) invalid = "amount_invalid";
        else if (!/^[A-Za-z]{3}$/.test(currency)) invalid = "currency_invalid";
        else if (status === "" || status.length > 40) invalid = "status_invalid";
        else if (occurredAt === null) invalid = "occurred_at_invalid";
        return {
            line: index + 1,
            providerRef,
            orderId,
            amountMinor,
            currency: currency.toUpperCase(),
            providerStatus: status,
            occurredAt,
            invalid,
        };
    });

/**
 * Provider statement import and matching (F-11, N-FIN-04).
 *
 * An import is one file. Every row is validated, de-duplicated (by `provider + provider_ref`, across files
 * too), and matched against the internal payment intents. A row that matches nothing, or matches an intent
 * whose amount, currency or state disagrees, is kept with its reason so Finance reviews it by hand; nothing
 * is silently dropped and nothing is silently "fixed". A re-import is safe: the same rows become `duplicate`.
 */
export class StatementImportService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async import(
        staff: AuthenticatedStaff,
        input: {
            fileName: string;
            provider: string;
            csv: string;
            synthetic?: boolean;
            environment?: "sandbox" | "live";
        },
        session: ClientSession,
    ) {
        if (input.csv.length > max_bytes) {
            throw new ValidationError([{ field: "csv", message: "That file is too large." }]);
        }
        const table = parseCsv(input.csv);
        if (table.length === 0) {
            throw new ValidationError([{ field: "csv", message: "The file is empty." }]);
        }
        const header = table[0]?.map((h) => h.toLowerCase()) ?? [];
        const expected = [...statement_columns];
        const headerOk =
            header.length === expected.length &&
            expected.every((column, index) => header[index] === column);
        const dataRows = table.slice(1);
        const rejectionReason = !headerOk
            ? `header_invalid: expected ${expected.join(",")}`
            : dataRows.length === 0
              ? "no_rows"
              : dataRows.length > max_rows
                ? "too_many_rows"
                : null;
        const fileHash = createHash("sha256").update(input.csv).digest("hex");
        const environment = input.environment ?? "sandbox";
        const synthetic = input.synthetic ?? environment === "sandbox";

        if (rejectionReason) {
            const [doc] = await StatementImportModel.create(
                [
                    {
                        fileHash,
                        fileName: input.fileName.slice(0, 200),
                        provider: input.provider.slice(0, 40),
                        environment,
                        synthetic,
                        simulation: synthetic ? demo_simulated_label : null,
                        totalRows: 0,
                        rowCounts: {},
                        matchedMinor: 0,
                        unmatchedMinor: 0,
                        mismatchMinor: 0,
                        rejected: true,
                        rejectionReason,
                        importedBy: new Types.ObjectId(staff.id),
                    },
                ],
                { session },
            );
            await this.audit.record(
                {
                    event: "money.statement_import_rejected",
                    actorId: staff.id,
                    targetType: "statement_import",
                    targetId: doc!._id,
                    metadata: { reason: rejectionReason },
                },
                { session },
            );
            return {
                import: importView(doc!.toObject()),
                rows: [] as StatementRowView[],
            };
        }

        const parsed = parseRows(dataRows);
        const rowKeys = parsed.map((row) => `${input.provider}:${row.providerRef}`);
        const seen = new Set<string>();
        const already = new Set(
            (
                await StatementRowModel.find({ rowKey: { $in: rowKeys } })
                    .select({ rowKey: 1 })
                    .session(session)
                    .lean()
                    .exec()
            ).map((row) => row.rowKey),
        );
        const orderIds = [
            ...new Set(parsed.map((row) => row.orderId).filter((value) => value !== "")),
        ];
        const intents = await PaymentIntentModel.find({
            $or: [{ orderId: { $in: orderIds } }, { providerOrderId: { $in: orderIds } }],
        })
            .session(session)
            .lean()
            .exec();
        const byOrder = new Map<string, (typeof intents)[number]>();
        for (const intent of intents) {
            byOrder.set(intent.orderId, intent);
            if (intent.providerOrderId) byOrder.set(intent.providerOrderId, intent);
        }

        const counts: Record<string, number> = {};
        let matchedMinor = 0;
        let unmatchedMinor = 0;
        let mismatchMinor = 0;
        const rows: Record<string, unknown>[] = [];
        parsed.forEach((row, index) => {
            const rowKey = rowKeys[index]!;
            let state: StatementRowState;
            let reason: string | null = row.invalid;
            let intentId: Types.ObjectId | null = null;
            if (row.invalid) {
                state = "invalid";
            } else if (seen.has(rowKey) || already.has(rowKey)) {
                state = "duplicate";
                reason = "provider_ref_already_imported";
            } else {
                seen.add(rowKey);
                const intent = byOrder.get(row.orderId);
                if (!intent) {
                    state = "unmatched";
                    reason = "no_internal_payment";
                } else {
                    intentId = intent._id;
                    if (intent.amountMinor !== row.amountMinor) {
                        state = "mismatch";
                        reason = "amount_mismatch";
                    } else if (intent.currency !== row.currency) {
                        state = "mismatch";
                        reason = "currency_mismatch";
                    } else if (
                        /^(fail|failed|declined|cancel|cancelled)$/i.test(row.providerStatus) &&
                        intent.status === "verified"
                    ) {
                        state = "mismatch";
                        reason = "provider_status_conflict";
                    } else {
                        state = "matched";
                        reason = null;
                    }
                }
            }
            if (state === "matched") matchedMinor += row.amountMinor ?? 0;
            else if (state === "unmatched") unmatchedMinor += row.amountMinor ?? 0;
            else if (state === "mismatch") mismatchMinor += row.amountMinor ?? 0;
            counts[state] = (counts[state] ?? 0) + 1;
            rows.push({
                importId: null,
                line: row.line,
                providerRef: row.providerRef,
                orderId: row.orderId,
                amountMinor: row.amountMinor,
                currency: row.currency,
                providerStatus: row.providerStatus,
                occurredAt: row.occurredAt,
                rowKey,
                state,
                reason,
                paymentIntentId: intentId,
            });
        });

        const [doc] = await StatementImportModel.create(
            [
                {
                    fileHash,
                    fileName: input.fileName.slice(0, 200),
                    provider: input.provider.slice(0, 40),
                    environment,
                    synthetic,
                    simulation: synthetic ? demo_simulated_label : null,
                    totalRows: parsed.length,
                    rowCounts: counts,
                    matchedMinor,
                    unmatchedMinor,
                    mismatchMinor,
                    rejected: false,
                    rejectionReason: null,
                    importedBy: new Types.ObjectId(staff.id),
                },
            ],
            { session },
        );
        if (!doc) throw new ConflictError("The statement could not be imported.");
        const saved = await StatementRowModel.insertMany(
            rows.map((row) => ({ ...row, importId: doc._id })),
            { session, ordered: true },
        );
        await this.audit.record(
            {
                event: "money.statement_imported",
                actorId: staff.id,
                targetType: "statement_import",
                targetId: doc._id,
                metadata: {
                    totalRows: parsed.length,
                    matched: counts.matched ?? 0,
                    unmatched: counts.unmatched ?? 0,
                    mismatch: counts.mismatch ?? 0,
                    duplicate: counts.duplicate ?? 0,
                    invalid: counts.invalid ?? 0,
                    synthetic,
                },
            },
            { session },
        );
        return {
            import: importView(doc.toObject()),
            rows: saved.map((row) => rowView(row.toObject() as StatementRowDoc)),
        };
    }

    /** A row Finance reviewed by hand: the note is the only thing that changes, the state is evidence. */
    public async reviewRow(
        staff: AuthenticatedStaff,
        importId: string,
        rowId: string,
        note: string,
        session: ClientSession,
    ) {
        const row = await StatementRowModel.findOne({
            _id: oid(rowId, "Statement row"),
            importId: oid(importId, "Statement import"),
        })
            .session(session)
            .exec();
        if (!row) throw new NotFoundError("That statement row does not exist.");
        if (row.review) throw new ConflictError("That row has already been reviewed.");
        await StatementRowModel.updateOne(
            { _id: row._id },
            { $set: { review: { note, byId: new Types.ObjectId(staff.id), at: new Date() } } },
            { session },
        ).exec();
        await this.audit.record(
            {
                event: "money.statement_row_reviewed",
                actorId: staff.id,
                targetType: "statement_row",
                targetId: row._id,
                metadata: { state: row.state, reason: row.reason ?? "none" },
            },
            { session },
        );
        const fresh = await StatementRowModel.findById(row._id).session(session).exec();
        return rowView(fresh!.toObject());
    }

    /** The newest imports with their per-state counts. */
    public async imports(session?: ClientSession) {
        const rows = await StatementImportModel.find()
            .sort({ createdAt: -1, _id: -1 })
            .limit(50)
            .session(session ?? null)
            .lean()
            .exec();
        const open = await StatementRowModel.aggregate<{ _id: string; n: number }>([
            { $match: { state: { $in: ["unmatched", "mismatch"] }, review: null } },
            { $group: { _id: "$state", n: { $sum: 1 } } },
        ])
            .session(session ?? null)
            .exec();
        return {
            imports: rows.map((row) => importView(row as unknown as StatementImportDoc)),
            openReview: {
                unmatched: open.find((row) => row._id === "unmatched")?.n ?? 0,
                mismatch: open.find((row) => row._id === "mismatch")?.n ?? 0,
            },
            rowStates: [...statement_row_states],
        };
    }

    /** One import with its rows, optionally only the states Finance still has to look at. */
    public async detail(id: string, state?: StatementRowState, session?: ClientSession) {
        const doc = await StatementImportModel.findById(oid(id, "Statement import"))
            .session(session ?? null)
            .lean()
            .exec();
        if (!doc) throw new NotFoundError("That statement import does not exist.");
        const rows = await StatementRowModel.find({
            importId: doc._id,
            ...(state ? { state } : {}),
        })
            .sort({ line: 1, _id: 1 })
            .limit(500)
            .session(session ?? null)
            .lean()
            .exec();
        return {
            import: importView(doc),
            rows: rows.map((row) => rowView(row as unknown as StatementRowDoc)),
        };
    }
}

export const statementImportService = new StatementImportService();
