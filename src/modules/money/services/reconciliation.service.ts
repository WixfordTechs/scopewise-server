import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { ConflictError, InvalidIdError, NotFoundError } from "@shared/errors/app.error.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { StaffNotificationProducer } from "@modules/notifications/staff-notification.producer.js";
import {
    ReconciliationRunModel,
    StatementModel,
} from "@modules/money/models/reconciliation.model.js";
import { ledgerService, type LedgerService } from "@modules/money/services/ledger.service.js";

const dhakaDay = (at: Date): string =>
    new Date(at.getTime() + 6 * 3_600_000).toISOString().slice(0, 10);

/**
 * Daily reconciliation (F-11, N-FIN-04). With no partner API, Finance records the statement balance by hand. The job
 * compares it with the ledger's cash at the partner; a mismatch is audited, alerted and stays open until resolved by
 * hand. With no statement it says so, never "ok".
 */
export class ReconciliationService {
    constructor(
        private readonly ledger: LedgerService = ledgerService,
        private readonly audit: AuditService = auditService,
        private readonly alerts: StaffNotificationProducer = new StaffNotificationProducer(),
    ) {}

    public async recordStatement(
        staff: AuthenticatedStaff,
        input: { balanceMinor: number; asOf: Date; note: string },
        session: ClientSession,
    ) {
        const [doc] = await StatementModel.create(
            [{ ...input, recordedBy: new Types.ObjectId(staff.id) }],
            { session },
        );
        await this.audit.record(
            {
                event: "money.statement_recorded",
                actorId: staff.id,
                targetType: "reconciliation",
                targetId: doc!._id,
                metadata: { balanceMinor: input.balanceMinor, asOf: input.asOf.toISOString() },
            },
            { session },
        );
        return this.summary(session);
    }

    /** One run per Dhaka day; a repeat for the same day returns the stored run. */
    public async runDaily(now: Date): Promise<string> {
        const day = dhakaDay(now);
        return withTransaction(async (session) => {
            const existing = await ReconciliationRunModel.findOne({ day }).session(session).exec();
            if (existing) return existing.status;
            const integrity = await this.ledger.integrity(session);
            const statement = await StatementModel.findOne()
                .sort({ asOf: -1, createdAt: -1 })
                .session(session)
                .exec();
            const difference = statement
                ? statement.balanceMinor - integrity.expectedCashMinor
                : null;
            const status = !statement
                ? "no_statement"
                : difference === 0 && integrity.ok
                  ? "ok"
                  : "discrepancy";
            const [run] = await ReconciliationRunModel.create(
                [
                    {
                        day,
                        status,
                        expectedMinor: integrity.expectedCashMinor,
                        statementMinor: statement?.balanceMinor ?? null,
                        differenceMinor: difference,
                        integrityOk: integrity.ok,
                    },
                ],
                { session },
            );
            if (status === "discrepancy") {
                await this.audit.record(
                    {
                        event: "money.discrepancy_found",
                        targetType: "reconciliation",
                        targetId: run!._id,
                        metadata: { differenceMinor: difference ?? 0, day },
                    },
                    { session },
                );
                await this.alerts.discrepancyFound({ day, runId: run!._id.toString() }, session);
            }
            return status;
        });
    }

    public async resolve(
        staff: AuthenticatedStaff,
        id: string,
        note: string,
        session: ClientSession,
    ) {
        if (!Types.ObjectId.isValid(id)) throw new InvalidIdError("Run is not a valid id.");
        const run = await ReconciliationRunModel.findById(id).session(session).exec();
        if (!run) throw new NotFoundError("That reconciliation run does not exist.");
        const res = await ReconciliationRunModel.updateOne(
            { _id: run._id, status: "discrepancy", resolution: null },
            { $set: { resolution: { note, byId: new Types.ObjectId(staff.id), at: new Date() } } },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("Only an open discrepancy can be resolved.");
        await this.audit.record(
            {
                event: "money.discrepancy_resolved",
                actorId: staff.id,
                targetType: "reconciliation",
                targetId: run._id,
                metadata: { day: run.day },
            },
            { session },
        );
        return this.summary(session);
    }

    public async summary(session?: ClientSession) {
        const sx = session ?? null;
        const [run, statement, integrity] = await Promise.all([
            ReconciliationRunModel.findOne().sort({ day: -1 }).session(sx).lean().exec(),
            StatementModel.findOne().sort({ asOf: -1, createdAt: -1 }).session(sx).lean().exec(),
            this.ledger.integrity(session),
        ]);
        const open = await ReconciliationRunModel.findOne({
            status: "discrepancy",
            resolution: null,
        })
            .sort({ day: -1 })
            .session(sx)
            .lean()
            .exec();
        return {
            expectedCashMinor: integrity.expectedCashMinor,
            integrityOk: integrity.ok,
            statementMinor: statement?.balanceMinor ?? null,
            statementAsOf: statement?.asOf.toISOString() ?? null,
            lastRunDay: run?.day ?? null,
            lastRunStatus: run?.status ?? null,
            openDiscrepancy: open
                ? {
                      id: open._id.toString(),
                      day: open.day,
                      differenceMinor: open.differenceMinor ?? 0,
                  }
                : null,
        };
    }
}

export const reconciliationService = new ReconciliationService();
