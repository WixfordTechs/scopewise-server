import { createHash } from "node:crypto";
import { Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { InvalidIdError, VersionConflictError } from "@shared/errors/app.error.js";
import { currencyDefinition } from "@shared/money/currency.js";
import {
    rate_card_currency,
    rate_card_labels,
    rate_card_roles,
    type RateCardRole,
} from "@modules/rates/rate-card.constants.js";
import type { SaveAgencyRateCardInput } from "@modules/rates/rate-card.schemas.js";
import {
    AgencyRateCardModel,
    type AgencyRateCardDoc,
} from "@modules/rates/models/agency-rate-card.model.js";
import { resolveAgencyActor, resolveAgencyWriter } from "@modules/profile/services/agency-scope.js";

/**
 * The agency's own rate card (N-RATE-02). Same discipline as the platform card — integer minor units, the approved
 * currency, immutable versions — with two differences the owner chose: the agency owns it, and it is visible to the
 * agency's team and to staff only (never on a public page).
 *
 * Reading is open to every member of the agency; saving is the owner's or a manager's, like the profile.
 */

const history_shown = 20;

const checksumOf = (rates: Record<RateCardRole, number>): string =>
    createHash("sha256")
        .update(JSON.stringify([rate_card_currency, ...rate_card_roles.map((r) => [r, rates[r]])]))
        .digest("hex");

const toRates = (source: unknown): Record<RateCardRole, number> => {
    const plain =
        typeof (source as { toObject?: unknown })?.toObject === "function"
            ? (source as { toObject: () => Partial<Record<RateCardRole, number>> }).toObject()
            : ((source ?? {}) as Partial<Record<RateCardRole, number>>);
    return Object.fromEntries(
        rate_card_roles.map((role) => [role, Number(plain[role] ?? 0)]),
    ) as Record<RateCardRole, number>;
};

const toEntry = (row: AgencyRateCardDoc) => ({
    version: row.version,
    rates: toRates(row.rates),
    savedAt: row.createdAt.toISOString(),
});

export class AgencyRateCardService {
    constructor(private readonly audit: AuditService = auditService) {}

    /** A member of the agency reads its card. */
    public async get(userId: string, roles: readonly string[]) {
        const actor = await resolveAgencyActor(userId, roles);
        return this.view(actor.agencyUserId);
    }

    /** Staff read, by the agency's account id (the `vet` permission is enforced by the router). */
    public async forStaff(agencyUserId: string) {
        if (!Types.ObjectId.isValid(agencyUserId)) {
            throw new InvalidIdError("That is not a valid agency id.");
        }
        return this.view(new Types.ObjectId(agencyUserId));
    }

    public async save(userId: string, roles: readonly string[], input: SaveAgencyRateCardInput) {
        const actor = await resolveAgencyWriter(userId, roles);
        const rates = toRates(input.rates);

        await withTransaction(async (session) => {
            const latest = await AgencyRateCardModel.findOne({ agencyUserId: actor.agencyUserId })
                .sort({ version: -1 })
                .session(session)
                .exec();
            if ((latest?.version ?? 0) !== input.version) {
                throw new VersionConflictError(
                    `Version conflict: current version is ${latest?.version ?? 0}`,
                );
            }
            const checksum = checksumOf(rates);
            const version = input.version + 1;
            try {
                await AgencyRateCardModel.create(
                    [
                        {
                            agencyUserId: actor.agencyUserId,
                            version,
                            currency: rate_card_currency,
                            rates,
                            checksum,
                            createdBy: new Types.ObjectId(userId),
                            createdAt: new Date(),
                        },
                    ],
                    { session },
                );
            } catch (error) {
                // Two saves from the same version race on the unique {agency, version} index.
                if ((error as { code?: number }).code === 11000) {
                    throw new VersionConflictError(
                        `Version conflict: current version is ${version}`,
                    );
                }
                throw error;
            }
            await this.audit.record(
                {
                    event: "user.agency_rates_updated",
                    actorId: userId,
                    targetType: "user",
                    targetId: actor.agencyUserId,
                    metadata: { version, fromVersion: input.version },
                },
                { session },
            );
        });
        return this.view(actor.agencyUserId);
    }

    private async view(agencyUserId: Types.ObjectId) {
        const rows = await AgencyRateCardModel.find({ agencyUserId })
            .sort({ version: -1 })
            .limit(history_shown)
            .exec();
        const [current] = rows;
        return {
            currency: rate_card_currency,
            exponent: currencyDefinition(rate_card_currency).exponent,
            version: current?.version ?? 0,
            current: current ? toEntry(current) : null,
            history: rows.map(toEntry),
            roles: rate_card_roles.map((key) => ({ key, label: rate_card_labels[key] })),
        };
    }
}

export const agencyRateCardService = new AgencyRateCardService();
