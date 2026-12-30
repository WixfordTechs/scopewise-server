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
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { demo_simulated_label } from "@modules/money/money.constants.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { SettlementModel, type SettlementDoc } from "@modules/money/models/settlement.model.js";
import { ledgerService, type LedgerService } from "@modules/money/services/ledger.service.js";

const oid = (value: string, what: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError(`${what} is not a valid id.`);
    return new Types.ObjectId(value);
};
const day_ms = 24 * 3_600_000;

export interface SettlementView {
    readonly id: string;
    readonly agencyId: string;
    readonly agency: string;
    readonly periodStart: string;
    readonly periodEnd: string;
    readonly releasedGrossMinor: number;
    readonly feeMinor: number;
    readonly netReleasedMinor: number;
    readonly paidOutMinor: number;
    readonly closingBalanceMinor: number;
    readonly status: "draft" | "confirmed" | "void";
    readonly providerRef: string;
    readonly simulated: boolean;
    readonly simulation: string | null;
    readonly ledgerIntegrityOk: boolean;
    readonly confirmedAt: string | null;
    readonly voidReason: string | null;
    readonly createdAt: string;
}

/** The settlement reference is deterministic, so re-running a period gives the same reconciliation reference. */
const settlementRef = (key: string): string =>
    `${demo_simulated_label}-SETTLE-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;

/**
 * Settlement calculation and records (F-08).
 *
 * A settlement is an internal statement of what one agency was owed for a period: the agency share of the
 * milestone funds released in that window, minus the transaction fee, minus the payouts that left the balance.
 * It is computed from the ledger and the fund release snapshots, never recalculated from today's fee version,
 * so a historical settlement keeps matching the transactions it describes.
 *
 * No partner settlement feed exists, so the record carries a deterministic **simulated** reconciliation
 * reference (`DEMO_SIMULATED-SETTLE-…`). It is not a bank statement and not a transfer.
 */
export class SettlementService {
    constructor(
        private readonly ledger: LedgerService = ledgerService,
        private readonly audit: AuditService = auditService,
    ) {}

    /** Pure calculation for one agency and one period. Reads only immutable facts. */
    public async calculate(
        agencyId: Types.ObjectId,
        periodStart: Date,
        periodEnd: Date,
        session?: ClientSession,
    ) {
        const sx = session ?? null;
        const funds = await FundModel.find({
            agencyId,
            "release.at": { $gte: periodStart, $lte: periodEnd },
        })
            .select({ release: 1, amountMinor: 1 })
            .session(sx)
            .lean()
            .exec();
        const releasedGrossMinor = funds.reduce((sum, f) => sum + (f.release?.agencyMinor ?? 0), 0);
        const feeMinor = funds.reduce((sum, f) => sum + (f.release?.feeMinor ?? 0), 0);
        const debitRows = await LedgerEntryModel.aggregate<{ n: number }>([
            {
                $match: {
                    account: "agency_owed",
                    partyId: agencyId,
                    direction: "debit",
                    postedAt: { $gte: periodStart, $lte: periodEnd },
                },
            },
            { $group: { _id: null, n: { $sum: "$amountMinor" } } },
        ])
            .session(sx)
            .exec();
        const paidOutMinor = debitRows[0]?.n ?? 0;
        const closingBalanceMinor = await this.ledger.balance("agency_owed", session, {
            partyId: agencyId,
            until: periodEnd,
        });
        const integrity = await this.ledger.integrity(session);
        return {
            releasedGrossMinor,
            feeMinor,
            netReleasedMinor: releasedGrossMinor - feeMinor,
            paidOutMinor,
            closingBalanceMinor,
            ledgerIntegrityOk: integrity.ok,
        };
    }

    /** Records one period for one agency. Re-running the same period returns the stored record. */
    public async create(
        staff: AuthenticatedStaff,
        input: { agencyId: string; periodStart: Date; periodEnd: Date },
        session: ClientSession,
    ): Promise<SettlementView> {
        const agencyId = oid(input.agencyId, "Agency");
        if (Number.isNaN(input.periodStart.getTime()) || Number.isNaN(input.periodEnd.getTime())) {
            throw new ValidationError([{ field: "periodStart", message: "Give a valid period." }]);
        }
        if (input.periodEnd <= input.periodStart) {
            throw new ValidationError([
                { field: "periodEnd", message: "The period must end after it starts." },
            ]);
        }
        if (input.periodEnd.getTime() - input.periodStart.getTime() > 366 * day_ms) {
            throw new ValidationError([
                {
                    field: "periodEnd",
                    message: "A settlement period cannot be longer than a year.",
                },
            ]);
        }
        const key = `settle:${agencyId.toString()}:${input.periodStart.toISOString()}:${input.periodEnd.toISOString()}`;
        const existing = await SettlementModel.findOne({ settlementKey: key })
            .session(session)
            .exec();
        if (existing) return this.view(existing.toObject());
        const figures = await this.calculate(agencyId, input.periodStart, input.periodEnd, session);
        const [doc] = await SettlementModel.create(
            [
                {
                    settlementKey: key,
                    agencyId,
                    periodStart: input.periodStart,
                    periodEnd: input.periodEnd,
                    ...figures,
                    status: "draft",
                    providerRef: settlementRef(key),
                    simulated: true,
                    simulation: demo_simulated_label,
                    createdBy: new Types.ObjectId(staff.id),
                },
            ],
            { session },
        );
        if (!doc) throw new ConflictError("The settlement could not be recorded.");
        await this.audit.record(
            {
                event: "money.settlement_recorded",
                actorId: staff.id,
                targetType: "settlement",
                targetId: doc._id,
                metadata: {
                    netReleasedMinor: figures.netReleasedMinor,
                    closingBalanceMinor: figures.closingBalanceMinor,
                },
            },
            { session },
        );
        return this.view(doc.toObject());
    }

    public async confirm(
        staff: AuthenticatedStaff,
        id: string,
        session: ClientSession,
    ): Promise<SettlementView> {
        const doc = await this.load(id, session);
        const updated = await SettlementModel.findOneAndUpdate(
            { _id: doc._id, status: "draft" },
            {
                $set: {
                    status: "confirmed",
                    confirmedBy: new Types.ObjectId(staff.id),
                    confirmedAt: new Date(),
                },
            },
            { session, returnDocument: "after" },
        ).exec();
        if (!updated) throw new ConflictError("Only a draft settlement can be confirmed.");
        await this.audit.record(
            {
                event: "money.settlement_confirmed",
                actorId: staff.id,
                targetType: "settlement",
                targetId: doc._id,
                metadata: { providerRef: doc.providerRef },
            },
            { session },
        );
        return this.view(updated.toObject());
    }

    public async void(
        staff: AuthenticatedStaff,
        id: string,
        reason: string,
        session: ClientSession,
    ): Promise<SettlementView> {
        const doc = await this.load(id, session);
        const updated = await SettlementModel.findOneAndUpdate(
            { _id: doc._id, status: "draft" },
            { $set: { status: "void", voidReason: reason } },
            { session, returnDocument: "after" },
        ).exec();
        if (!updated) throw new ConflictError("Only a draft settlement can be voided.");
        await this.audit.record(
            {
                event: "money.settlement_void",
                actorId: staff.id,
                targetType: "settlement",
                targetId: doc._id,
                metadata: { reason: reason.slice(0, 80) },
            },
            { session },
        );
        return this.view(updated.toObject());
    }

    /** Newest first, showing the agency name where the profile has one. */
    public async list(session?: ClientSession) {
        const rows = await SettlementModel.find()
            .sort({ periodEnd: -1, createdAt: -1 })
            .limit(200)
            .session(session ?? null)
            .lean()
            .exec();
        const profiles = await AgencyProfileModel.find({
            userId: { $in: rows.map((r) => r.agencyId) },
        })
            .select({ userId: 1, agencyName: 1 })
            .session(session ?? null)
            .lean()
            .exec();
        const name = new Map(profiles.map((p) => [p.userId.toString(), p.agencyName]));
        return rows.map((row) => ({
            ...this.view(row as unknown as SettlementDoc),
            agency: name.get(row.agencyId.toString()) ?? "Unnamed agency",
        }));
    }

    public async load(id: string, session: ClientSession) {
        const doc = await SettlementModel.findById(oid(id, "Settlement")).session(session).exec();
        if (!doc) throw new NotFoundError("That settlement does not exist.");
        return doc;
    }

    public view(row: SettlementDoc, agency = ""): SettlementView {
        return {
            id: row._id.toString(),
            agencyId: row.agencyId.toString(),
            agency,
            periodStart: row.periodStart.toISOString(),
            periodEnd: row.periodEnd.toISOString(),
            releasedGrossMinor: row.releasedGrossMinor,
            feeMinor: row.feeMinor,
            netReleasedMinor: row.netReleasedMinor,
            paidOutMinor: row.paidOutMinor,
            closingBalanceMinor: row.closingBalanceMinor,
            status: row.status,
            providerRef: row.providerRef,
            simulated: row.simulated,
            simulation: row.simulation,
            ledgerIntegrityOk: row.ledgerIntegrityOk,
            confirmedAt: row.confirmedAt?.toISOString() ?? null,
            voidReason: row.voidReason,
            createdAt: row.createdAt.toISOString(),
        };
    }
}

export const settlementService = new SettlementService();
