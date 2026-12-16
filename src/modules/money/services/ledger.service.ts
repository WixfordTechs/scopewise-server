import type { Types, ClientSession } from "mongoose";
import {
    account_kind,
    ledger_accounts,
    type LedgerAccount,
} from "@modules/money/money.constants.js";
import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";

export interface PostingLine {
    readonly account: LedgerAccount;
    readonly direction: "debit" | "credit";
    readonly amountMinor: number;
    readonly partyId?: Types.ObjectId;
    readonly stream?: "subscription" | "sponsorship" | "introduction" | "transaction";
    readonly feeVersion?: number | null;
}

export interface Posting {
    /** Unique per posting: a repeat with the same key writes nothing (F-02). */
    readonly txKey: string;
    readonly refType: string;
    readonly refId: Types.ObjectId;
    readonly memo: string;
    readonly lines: readonly PostingLine[];
    readonly reversal?: boolean;
}

/** Half up to the minor unit, for amounts that stay far below 2^53 / 10_000. */
export const roundHalfUp = (numerator: number, denominator: number): number =>
    Math.floor((numerator * 2 + denominator) / (denominator * 2));

/**
 * The append-only double-entry ledger (M14-T05). A posting must balance and is written in the caller's
 * transaction together with the state change and the audit event, or not at all.
 */
export class LedgerService {
    /** Returns false when the posting already exists (a replay), true when it was written. */
    public async post(posting: Posting, session: ClientSession): Promise<boolean> {
        if (posting.lines.length < 2) throw new Error("A posting needs at least two lines.");
        let debit = 0;
        let credit = 0;
        for (const line of posting.lines) {
            if (!Number.isSafeInteger(line.amountMinor) || line.amountMinor <= 0) {
                throw new Error("A ledger amount must be a positive whole number of minor units.");
            }
            if (line.direction === "debit") debit += line.amountMinor;
            else credit += line.amountMinor;
        }
        if (debit !== credit)
            throw new Error(
                `Unbalanced posting ${posting.txKey}: ${debit} debit, ${credit} credit.`,
            );

        const exists = await LedgerEntryModel.exists({ txKey: posting.txKey }).session(session);
        if (exists) return false;
        const postedAt = new Date();
        await LedgerEntryModel.insertMany(
            posting.lines.map((line, index) => ({
                txKey: posting.txKey,
                line: index,
                account: line.account,
                direction: line.direction,
                amountMinor: line.amountMinor,
                refType: posting.refType,
                refId: posting.refId,
                partyId: line.partyId ?? null,
                stream: line.stream ?? null,
                feeVersion: line.feeVersion ?? null,
                memo: posting.memo,
                reversal: posting.reversal ?? false,
                postedAt,
            })),
            { session, ordered: true },
        );
        return true;
    }

    /** Net balance of an account in its natural direction, optionally for one party and up to a date. */
    public async balance(
        account: LedgerAccount,
        session?: ClientSession,
        options: { partyId?: Types.ObjectId; until?: Date } = {},
    ): Promise<number> {
        const rows = await LedgerEntryModel.aggregate<{ _id: string; n: number }>([
            {
                $match: {
                    account,
                    ...(options.partyId ? { partyId: options.partyId } : {}),
                    ...(options.until ? { postedAt: { $lte: options.until } } : {}),
                },
            },
            { $group: { _id: "$direction", n: { $sum: "$amountMinor" } } },
        ])
            .session(session ?? null)
            .exec();
        const debit = rows.find((r) => r._id === "debit")?.n ?? 0;
        const credit = rows.find((r) => r._id === "credit")?.n ?? 0;
        return account_kind[account] === "asset" ? debit - credit : credit - debit;
    }

    public async balances(session?: ClientSession): Promise<Record<LedgerAccount, number>> {
        const rows = await LedgerEntryModel.aggregate<{
            _id: { a: LedgerAccount; d: string };
            n: number;
        }>([{ $group: { _id: { a: "$account", d: "$direction" }, n: { $sum: "$amountMinor" } } }])
            .session(session ?? null)
            .exec();
        const out = Object.fromEntries(ledger_accounts.map((a) => [a, 0])) as Record<
            LedgerAccount,
            number
        >;
        for (const row of rows) {
            const sign = (account_kind[row._id.a] === "asset") === (row._id.d === "debit") ? 1 : -1;
            out[row._id.a] += sign * row.n;
        }
        return out;
    }

    /**
     * The two invariants: every debit has its credit, and cash at the partner equals what we owe plus what we earned.
     * (After a fee sweep the revenue is ours, still sitting in the partner account until Finance moves it.)
     */
    public async integrity(
        session?: ClientSession,
    ): Promise<{ ok: boolean; expectedCashMinor: number }> {
        const b = await this.balances(session);
        const owed =
            b.client_held +
            b.agency_owed +
            b.fees_unswept +
            b.payout_in_transit +
            b.refund_in_transit;
        const revenue =
            b.revenue_subscription +
            b.revenue_sponsorship +
            b.revenue_introduction +
            b.revenue_transaction;
        const sums = await LedgerEntryModel.aggregate<{ _id: string; n: number }>([
            { $group: { _id: "$direction", n: { $sum: "$amountMinor" } } },
        ])
            .session(session ?? null)
            .exec();
        const balanced =
            (sums.find((r) => r._id === "debit")?.n ?? 0) ===
            (sums.find((r) => r._id === "credit")?.n ?? 0);
        return {
            ok: balanced && b.partner_cash === owed + revenue,
            expectedCashMinor: b.partner_cash,
        };
    }
}

export const ledgerService = new LedgerService();
