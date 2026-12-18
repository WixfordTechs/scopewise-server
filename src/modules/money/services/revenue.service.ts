import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { revenue_streams, type LedgerAccount } from "@modules/money/money.constants.js";
import { ledgerService, type LedgerService } from "@modules/money/services/ledger.service.js";

const shortMonth = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });
const labels: Record<(typeof revenue_streams)[number], { label: string; description: string }> = {
    subscription: { label: "Subscriptions", description: "Monthly agency plans" },
    sponsorship: { label: "Sponsorship", description: "Sponsored placement" },
    introduction: { label: "Introductions", description: "Fee per approved introduction" },
    transaction: { label: "Transaction fees", description: "Percent of each released milestone" },
};

/** Revenue views (F-10): every number is a sum of ledger lines and nothing else. */
export class RevenueService {
    constructor(private readonly ledger: LedgerService = ledgerService) {}

    public async snapshot(now = new Date()) {
        // Months are Dhaka months: shift by six hours, then read the UTC parts.
        const shifted = new Date(now.getTime() + 6 * 3_600_000);
        const months = Array.from({ length: 6 }, (_, i) => {
            const d = new Date(
                Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() - (5 - i), 1),
            );
            return {
                key: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`,
                label: shortMonth.format(d),
                start: new Date(d.getTime() - 6 * 3_600_000),
            };
        });
        const first = months[0]!.start;
        const rows = await LedgerEntryModel.find({
            account: { $in: revenue_streams.map((s) => `revenue_${s}` as LedgerAccount) },
            postedAt: { $gte: first },
        })
            .sort({ postedAt: -1 })
            .lean()
            .exec();
        const monthOf = (at: Date): string => {
            const d = new Date(at.getTime() + 6 * 3_600_000);
            return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
        };
        const signed = (r: { direction: string; amountMinor: number }): number =>
            r.direction === "credit" ? r.amountMinor : -r.amountMinor;
        const streams = revenue_streams.map((stream) => ({
            key: stream,
            ...labels[stream],
            values: months.map((m) =>
                rows
                    .filter(
                        (r) => r.account === `revenue_${stream}` && monthOf(r.postedAt) === m.key,
                    )
                    .reduce((sum, r) => sum + signed(r), 0),
            ),
        }));
        const nonRevenue = [];
        for (const [key, label, account] of [
            ["held", "Client money held by the partner", "client_held"],
            ["owed", "Owed to agencies", "agency_owed"],
            ["refunds", "Refunds in transit", "refund_in_transit"],
        ] as const) {
            const values: number[] = [];
            for (let i = 0; i < months.length; i += 1) {
                const end =
                    i + 1 < months.length ? new Date(months[i + 1]!.start.getTime() - 1) : now;
                values.push(await this.ledger.balance(account, undefined, { until: end }));
            }
            nonRevenue.push({ key, label, values });
        }
        return {
            months: months.map((m) => m.label),
            streams,
            ledger: rows.slice(0, 50).map((r) => ({
                id: r._id.toString(),
                stream: r.stream ?? "transaction",
                description: r.memo,
                amountMinor: signed(r),
                at: r.postedAt.toISOString(),
                reversal: r.reversal,
            })),
            nonRevenue,
        };
    }
}

export const revenueService = new RevenueService();
