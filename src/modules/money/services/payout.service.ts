import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ConflictError, InvalidIdError, NotFoundError } from "@shared/errors/app.error.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";
import { demo_simulated_label, payout_ledger_key } from "@modules/money/money.constants.js";
import { PayoutModel, type PayoutDoc } from "@modules/money/models/payout.model.js";
import {
    activePayoutProvider,
    type PayoutProvider,
} from "@modules/money/services/payout-provider.js";
import { ledgerService, type LedgerService } from "@modules/money/services/ledger.service.js";

const oid = (value: string, what: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError(`${what} is not a valid id.`);
    return new Types.ObjectId(value);
};

/**
 * Payout execution and retry (F-07).
 *
 * The payout state machine stays `review → sent → { paid | failed }` where a rejection is final. Execution goes
 * through a provider-neutral port (`payout-provider.ts`), and the only port today is the deterministic
 * simulated one: a payout marked paid here is **not** a bank transfer and is always labelled `DEMO_SIMULATED`
 * with a deterministic reconciliation reference.
 */
export class PayoutService {
    constructor(
        private readonly ledger: LedgerService = ledgerService,
        private readonly audit: AuditService = auditService,
        private readonly provider: () => PayoutProvider = activePayoutProvider,
    ) {}

    /**
     * Executes a sent payout through the payout port. Idempotent: only a payout in `sent` can be executed, so a
     * replay is a 409 and a second ledger posting is never written.
     */
    public async execute(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const payout = await this.load(id, session);
        if (payout.status !== "sent") {
            throw new ConflictError("Only a sent payout can be marked paid.");
        }
        // The round this execution belongs to is the attempt the payout was sent on: `attempts` is only
        // incremented below, so the ledger key of this round cannot collide with a previous one.
        const round = payout.attempts ?? 0;
        const port = this.provider();
        const result = await port.execute({
            payoutId: payout._id.toString(),
            agencyId: payout.agencyId.toString(),
            amountMinor: payout.amountMinor,
            currency: "BDT",
            method: payout.method,
            accountName: payout.accountName,
        });
        if (result.status === "simulated_failed") {
            await this.fail(staff, id, result.failureReason ?? "provider_failed", session);
            return this.reload(payout._id, session);
        }
        const updated = await PayoutModel.findOneAndUpdate(
            { _id: payout._id, status: "sent" },
            {
                $set: {
                    status: "paid",
                    paidAt: new Date(),
                    simulated: true,
                    simulation: demo_simulated_label,
                    reconciliationRef: result.reference,
                    lastFailureReason: null,
                },
                $inc: { attempts: 1 },
            },
            { session, returnDocument: "after" },
        ).exec();
        if (!updated) throw new ConflictError("Only a sent payout can be marked paid.");
        await this.ledger.post(
            {
                txKey: payout_ledger_key(payout._id.toString(), "paid", round),
                refType: "payout",
                refId: payout._id,
                memo: "Payout settled (DEMO_SIMULATED)",
                lines: [
                    {
                        account: "payout_in_transit",
                        direction: "debit",
                        amountMinor: payout.amountMinor,
                        partyId: payout.agencyId,
                    },
                    {
                        account: "partner_cash",
                        direction: "credit",
                        amountMinor: payout.amountMinor,
                    },
                ],
            },
            session,
        );
        await this.audit.record(
            {
                event: "money.payout_simulated",
                actorId: staff.id,
                targetType: "payout",
                targetId: payout._id,
                metadata: {
                    amountMinor: payout.amountMinor,
                    simulation: demo_simulated_label,
                    reference: result.reference,
                },
            },
            { session },
        );
        await queueNotice(
            {
                userId: payout.agencyId.toString(),
                kind: "money.payout_paid",
                title: "Your withdrawal was processed",
                subtitle: "This is a DEMO simulation. No bank transfer was made.",
                key: `payout:${payout._id.toString()}:paid`,
            },
            session,
        );
        return this.reload(payout._id, session);
    }

    /** A transfer the partner could not complete: the money is owed to the agency again (reversing posting). */
    public async fail(
        staff: AuthenticatedStaff,
        id: string,
        reason: string,
        session: ClientSession,
    ) {
        const payout = await this.load(id, session);
        const updated = await PayoutModel.findOneAndUpdate(
            { _id: payout._id, status: "sent" },
            {
                $set: { status: "failed", lastFailureReason: reason.slice(0, 120) },
                $inc: { attempts: 1 },
            },
            { session, returnDocument: "after" },
        ).exec();
        if (!updated) throw new ConflictError("Only a sent payout can fail.");
        await this.ledger.post(
            {
                txKey: payout_ledger_key(payout._id.toString(), "failed", payout.attempts ?? 0),
                refType: "payout",
                refId: payout._id,
                memo: "Payout failed, returned to the agency's balance",
                reversal: true,
                lines: [
                    {
                        account: "payout_in_transit",
                        direction: "debit",
                        amountMinor: payout.amountMinor,
                        partyId: payout.agencyId,
                    },
                    {
                        account: "agency_owed",
                        direction: "credit",
                        amountMinor: payout.amountMinor,
                        partyId: payout.agencyId,
                    },
                ],
            },
            session,
        );
        await this.audit.record(
            {
                event: "money.payout_failed",
                actorId: staff.id,
                targetType: "payout",
                targetId: payout._id,
                metadata: { reason: reason.slice(0, 80), attempt: updated.attempts },
            },
            { session },
        );
        await queueNotice(
            {
                userId: payout.agencyId.toString(),
                kind: "money.payout_failed",
                title: "Your withdrawal could not be completed",
                subtitle: "The balance is yours again.",
                key: `payout:${payout._id.toString()}:failed:${updated.attempts}`,
            },
            session,
        );
        return this.reload(payout._id, session);
    }

    /**
     * Puts a failed payout back into review so staff can look again and retry. The attempt counter is kept, so a
     * payout that keeps failing is visible in the history instead of looping silently.
     */
    public async retry(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const payout = await this.load(id, session);
        const updated = await PayoutModel.findOneAndUpdate(
            { _id: payout._id, status: "failed" },
            { $set: { status: "review", sentAt: null, approvedBy: null } },
            { session, returnDocument: "after" },
        ).exec();
        if (!updated) throw new ConflictError("Only a failed payout can be retried.");
        await this.audit.record(
            {
                event: "money.payout_retried",
                actorId: staff.id,
                targetType: "payout",
                targetId: payout._id,
                metadata: { attempt: updated.attempts },
            },
            { session },
        );
        return this.reload(payout._id, session);
    }

    /** The agency's own view of one payout, so it never sees staff-only check details. */
    public async forAgency(agencyId: string, id: string) {
        const payout = await PayoutModel.findById(oid(id, "Payout")).lean().exec();
        if (payout?.agencyId.toString() !== agencyId) {
            throw new NotFoundError("That withdrawal does not exist.");
        }
        return this.agencyView(payout);
    }

    public agencyView(row: PayoutDoc) {
        return {
            id: row._id.toString(),
            amountMinor: row.amountMinor,
            method: row.method,
            status: row.status,
            requestedAt: row.requestedAt.toISOString(),
            sentAt: row.sentAt?.toISOString() ?? null,
            paidAt: row.paidAt?.toISOString() ?? null,
            simulated: row.simulated,
            simulation: row.simulation,
            reconciliationRef: row.reconciliationRef,
            attempts: row.attempts ?? 0,
        };
    }

    private async load(id: string, session: ClientSession) {
        const doc = await PayoutModel.findById(oid(id, "Payout")).session(session).exec();
        if (!doc) throw new NotFoundError("That payout does not exist.");
        return doc;
    }

    private async reload(id: Types.ObjectId, session: ClientSession): Promise<PayoutDoc> {
        const doc = await PayoutModel.findById(id).session(session).exec();
        if (!doc) throw new NotFoundError("That payout does not exist.");
        return doc.toObject();
    }
}

export const payoutService = new PayoutService();
