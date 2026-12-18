import { Types, type ClientSession } from "mongoose";
import { z } from "zod";
import { NotFoundError } from "@shared/errors/app.error.js";
import { decodeCursor, encodeCursor, seekCondition } from "@shared/http/pagination.js";
import { payout_methods } from "@modules/money/money.constants.js";
import { PayoutModel } from "@modules/money/models/payout.model.js";
import { moneyService, type MoneyService } from "@modules/money/services/money.service.js";
import { moneySettingsService } from "@modules/money/services/money-settings.service.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";

export const withdrawSchema = z
    .object({
        amountMinor: z.number().int().min(1),
        method: z.enum(payout_methods),
        accountName: z.string().trim().min(2).max(120),
    })
    .strict();
export const walletQuerySchema = z
    .object({
        limit: z.coerce.number().int().min(1).max(50).default(10),
        cursor: z.string().trim().min(1).max(512).optional(),
    })
    .strict();

/** The agency's own view of its money: what it can withdraw, the withdrawal rules, and its requests. */
export class WalletService {
    constructor(private readonly money: MoneyService = moneyService) {}

    public async wallet(agencyId: string, query: z.infer<typeof walletQuerySchema>) {
        if (!Types.ObjectId.isValid(agencyId))
            throw new NotFoundError("That agency does not exist.");
        const id = new Types.ObjectId(agencyId);
        const conditions: Record<string, unknown>[] = [{ agencyId: id }];
        if (query.cursor) {
            const cursor = decodeCursor(query.cursor, ["at", "id"] as const);
            conditions.push(
                seekCondition({
                    field: "requestedAt",
                    direction: "desc",
                    value: new Date(String(cursor.at)),
                    id: new Types.ObjectId(String(cursor.id)),
                }),
            );
        }
        const [rows, profile, availableMinor, minimumMinor] = await Promise.all([
            PayoutModel.find({ $and: conditions })
                .sort({ requestedAt: -1, _id: -1 })
                .limit(query.limit + 1)
                .lean()
                .exec(),
            AgencyProfileModel.findOne({ userId: id }).select({ agencyName: 1 }).lean().exec(),
            this.money.availableFor(agencyId),
            moneySettingsService.minimumPayoutMinor(),
        ]);
        const page = rows.slice(0, query.limit);
        const last = page[page.length - 1];
        return {
            agencyName: profile?.agencyName ?? "",
            availableMinor,
            minimumMinor,
            methods: [...payout_methods],
            payouts: page.map((p) => ({
                id: p._id.toString(),
                amountMinor: p.amountMinor,
                method: p.method,
                status: p.status,
                requestedAt: p.requestedAt.toISOString(),
                paidAt: p.paidAt?.toISOString() ?? null,
            })),
            next:
                rows.length > query.limit && last
                    ? encodeCursor({ at: last.requestedAt.toISOString(), id: last._id.toString() })
                    : null,
        };
    }

    public async withdraw(
        agencyId: string,
        input: z.infer<typeof withdrawSchema>,
        session: ClientSession,
    ): Promise<string> {
        return this.money.requestPayout({ agencyId, ...input, methodVerified: false }, session);
    }
}

export const walletService = new WalletService();
