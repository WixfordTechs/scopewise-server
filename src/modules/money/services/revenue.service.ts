import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { revenue_streams, type LedgerAccount } from "@modules/money/money.constants.js";
import { ledgerService, type LedgerService } from "@modules/money/services/ledger.service.js";

const shortMonth = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });
const labels: Record<(typeof revenue_streams)[number], { label: string; description: string }> = {
    subscription: { label: "Subscriptions", description: "Monthly agency plans" },
    sponsorship: { label: "Sponsorship", description: "Sponsored placement" },
    introduction: { label: "Introductions", description: "Fee per approved introduction" },
    transaction: { label: "Transaction fees", description: "Percent of each released milestone" },
};
/** Dhaka months: a plain +06:00 offset, applied in the database rather than by loading every line. */
const revenue_timezone = "+06:00";
/** How many recent ledger lines the view shows (the old in-memory slice was the newest 50). */
const revenue_ledger_page_limit = 50;

const signed = (row: { direction: string; amountMinor: number }): number =>
    row.direction === "credit" ? row.amountMinor : -row.amountMinor;

const revenue_accounts = revenue_streams.map((stream) => `revenue_${stream}` as LedgerAccount);

/** Revenue views (F-10): every number is a sum of ledger lines and nothing else. */
export class RevenueService {
    constructor(private readonly ledger: LedgerService = ledgerService) {}

    /**
     * ScopeWise revenue in a period: signed sum of the four revenue ledger accounts
     * (`credit - debit`) for lines posted in [since, until]. Matches F-10.
     */
    public async revenueMinor(since: Date, until = new Date()): Promise<number> {
        const rows = await LedgerEntryModel.aggregate<{ _id: null; totalMinor: number }>([
            {
                $match: {
                    account: { $in: revenue_accounts },
                    postedAt: { $gte: since, $lte: until },
                },
            },
            {
                $group: {
                    _id: null,
                    totalMinor: {
                        $sum: {
                            $cond: [
                                { $eq: ["$direction", "credit"] },
                                "$amountMinor",
                                { $multiply: ["$amountMinor", -1] },
                            ],
                        },
                    },
                },
            },
        ]).exec();
        return rows[0]?.totalMinor ?? 0;
    }

    /**
     * Gross milestone value released to agencies in a period: the sum of the stored
     * `release.agencyMinor` allocation on settled funds (before the platform fee).
     * Not revenue: the platform fee is recognised separately on the revenue accounts.
     */
    public async releasedToAgenciesMinor(since: Date, until = new Date()): Promise<number> {
        const rows = await FundModel.aggregate<{ _id: null; totalMinor: number }>([
            {
                $match: {
                    release: { $ne: null },
                    "release.at": { $gte: since, $lte: until },
                },
            },
            { $group: { _id: null, totalMinor: { $sum: "$release.agencyMinor" } } },
        ]).exec();
        return rows[0]?.totalMinor ?? 0;
    }

    /** Current liability balance held by the licensed partner for clients. */
    public clientMoneyHeldMinor(until = new Date()): Promise<number> {
        return this.ledger.balance("client_held", undefined, { until });
    }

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
        const accounts = revenue_accounts;
        // Six months of ledger lines are aggregated in MongoDB and only the newest page is loaded, so the
        // dashboard's memory is bounded by the page size rather than by total revenue history.
        const [totals, rows, releasedByMonth] = await Promise.all([
            LedgerEntryModel.aggregate<{
                readonly _id: { readonly account: string; readonly month: string };
                readonly totalMinor: number;
            }>([
                { $match: { account: { $in: accounts }, postedAt: { $gte: first } } },
                {
                    $group: {
                        _id: {
                            account: "$account",
                            month: {
                                $dateToString: {
                                    format: "%Y-%m",
                                    date: "$postedAt",
                                    timezone: revenue_timezone,
                                },
                            },
                        },
                        totalMinor: {
                            $sum: {
                                $cond: [
                                    { $eq: ["$direction", "credit"] },
                                    "$amountMinor",
                                    { $multiply: ["$amountMinor", -1] },
                                ],
                            },
                        },
                    },
                },
            ]).exec(),
            LedgerEntryModel.find({
                account: { $in: accounts },
                postedAt: { $gte: first },
            })
                .sort({ postedAt: -1, _id: -1 })
                .limit(revenue_ledger_page_limit)
                .lean()
                .exec(),
            FundModel.aggregate<{ readonly _id: string; readonly totalMinor: number }>([
                {
                    $match: {
                        release: { $ne: null },
                        "release.at": { $gte: first, $lte: now },
                    },
                },
                {
                    $group: {
                        _id: {
                            $dateToString: {
                                format: "%Y-%m",
                                date: "$release.at",
                                timezone: revenue_timezone,
                            },
                        },
                        totalMinor: { $sum: "$release.agencyMinor" },
                    },
                },
            ]).exec(),
        ]);
        const releasedMap = new Map(releasedByMonth.map((row) => [row._id, row.totalMinor]));
        const totalsByAccountMonth = new Map(
            totals.map((row) => [`${row._id.account}:${row._id.month}`, row.totalMinor]),
        );
        const streams = revenue_streams.map((stream) => ({
            key: stream,
            ...labels[stream],
            values: months.map((m) => totalsByAccountMonth.get(`revenue_${stream}:${m.key}`) ?? 0),
        }));
        const nonRevenue = [
            {
                key: "gmv",
                label: "Released to agencies",
                values: months.map((m) => releasedMap.get(m.key) ?? 0),
            },
        ];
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
            ledger: rows.map((r) => ({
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
