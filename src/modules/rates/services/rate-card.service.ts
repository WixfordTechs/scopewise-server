import { createHash } from "node:crypto";
import { Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ConflictError, NotFoundError, ValidationError } from "@shared/errors/app.error.js";
import { currencyDefinition } from "@shared/money/currency.js";
import {
    rate_card_currency,
    rate_card_labels,
    rate_card_roles,
    type RateCardRole,
} from "@modules/rates/rate-card.constants.js";
import {
    RateCardDraftModel,
    type RateCardDraftDoc,
} from "@modules/rates/models/rate-card-draft.model.js";
import {
    RateCardVersionModel,
    type RateCardVersionDoc,
} from "@modules/rates/models/rate-card-version.model.js";
import type {
    PublishRateCardInput,
    RateCardVersionsQuery,
    SaveRateCardInput,
} from "@modules/rates/rate-card.schemas.js";

/**
 * The platform rate card (M9-T04).
 *
 * Same shape as the Feature Library, for the same reason: staff edit a draft, `publish()` freezes it as the next
 * immutable version, and the estimation engine reads a **published** card. A card is money, so two more rules
 * apply: amounts are integer minor units in the approved currency, and the PM share is **stored only** —
 * X-FIN-04 defers percentage rounding, so nothing here computes a price from it.
 */

const zeroRates = (): Record<RateCardRole, number> =>
    Object.fromEntries(rate_card_roles.map((role) => [role, 0])) as Record<RateCardRole, number>;

const checksumOf = (currency: string, pmShareBps: number, rates: Record<RateCardRole, number>) =>
    createHash("sha256")
        .update(
            JSON.stringify([
                currency,
                pmShareBps,
                ...rate_card_roles.map((role) => [role, rates[role] ?? 0]),
            ]),
        )
        .digest("hex");

/**
 * A rates map from either a plain object or a Mongoose subdocument.
 *
 * Spreading a subdocument copies its internals (`$__parent`, `_doc`) rather than the values, which silently
 * produced a zero card — so the shape is read explicitly instead of trusted.
 */
const toRates = (source: unknown): Record<RateCardRole, number> => {
    const plain =
        typeof (source as { toObject?: unknown })?.toObject === "function"
            ? (source as { toObject: () => Partial<Record<RateCardRole, number>> }).toObject()
            : ((source ?? {}) as Partial<Record<RateCardRole, number>>);
    return Object.fromEntries(
        rate_card_roles.map((role) => [role, Number(plain[role] ?? 0)]),
    ) as Record<RateCardRole, number>;
};

const toDraftView = (row: RateCardDraftDoc | null) => {
    if (!row) {
        // "Not set yet" is a real state: a zero card would price everything at nothing.
        return {
            currency: rate_card_currency,
            exponent: currencyDefinition(rate_card_currency).exponent,
            rates: zeroRates(),
            pmShareBps: 0,
            version: 0,
            updatedAt: new Date(0).toISOString(),
            isSet: false,
        };
    }
    return {
        currency: row.currency,
        exponent: currencyDefinition(rate_card_currency).exponent,
        rates: toRates(row.rates),
        pmShareBps: row.pmShareBps,
        version: row.version,
        updatedAt: row.updatedAt.toISOString(),
        isSet: true,
    };
};

const toVersionEntry = (row: RateCardVersionDoc) => ({
    version: row.version,
    currency: row.currency,
    exponent: currencyDefinition(rate_card_currency).exponent,
    pmShareBps: row.pmShareBps,
    rates: toRates(row.rates),
    checksum: row.checksum,
    note: row.note ?? null,
    publishedAt: row.publishedAt.toISOString(),
    publishedBy: row.publishedBy.toString(),
});

export class RateCardService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async snapshot(): Promise<{
        draft: ReturnType<typeof toDraftView>;
        published: ReturnType<typeof toVersionEntry> | null;
        hasUnpublishedChanges: boolean;
        roles: { key: RateCardRole; label: string }[];
        pmShareComputable: boolean;
    }> {
        const [draft, latest] = await Promise.all([
            RateCardDraftModel.findOne({ singleton: "draft" }).exec(),
            RateCardVersionModel.findOne().sort({ version: -1 }).exec(),
        ]);
        const view = toDraftView(draft);
        const checksum = checksumOf(view.currency, view.pmShareBps, view.rates);

        return {
            draft: view,
            published: latest === null ? null : toVersionEntry(latest),
            hasUnpublishedChanges:
                !view.isSet || latest === null ? view.isSet : latest.checksum !== checksum,
            roles: rate_card_roles.map((key) => ({ key, label: rate_card_labels[key] })),
            // N-RATE-01 (approved 2026-12-16): half-up rounding is decided, so the share is priced server-side by
            // `estimate.pricing.ts`. Clients still never compute it themselves.
            pmShareComputable: true,
        };
    }

    public async versions(query: RateCardVersionsQuery): Promise<{
        items: ReturnType<typeof toVersionEntry>[];
        meta: { limit: number; hasNext: boolean };
    }> {
        const rows = await RateCardVersionModel.find()
            .sort({ version: -1 })
            .limit(query.limit)
            .exec();
        return {
            items: rows.map(toVersionEntry),
            meta: { limit: query.limit, hasNext: rows.length === query.limit },
        };
    }

    public async version(version: number): Promise<ReturnType<typeof toVersionEntry>> {
        const row = await RateCardVersionModel.findOne({ version }).exec();
        if (!row) throw new NotFoundError("That rate card version does not exist.");
        return toVersionEntry(row);
    }

    /** The read the estimation engine will use: the newest **published** card, never the draft. */
    public async publishedCard(): Promise<{
        version: number;
        currency: string;
        exponent: number;
        pmShareBps: number;
        rates: Record<RateCardRole, number>;
        checksum: string;
    } | null> {
        const row = await RateCardVersionModel.findOne().sort({ version: -1 }).exec();
        return row === null
            ? null
            : {
                  version: row.version,
                  currency: row.currency,
                  exponent: currencyDefinition(rate_card_currency).exponent,
                  pmShareBps: row.pmShareBps,
                  rates: toRates(row.rates),
                  checksum: row.checksum,
              };
    }

    /**
     * Save the draft. `version: 0` creates it; any other value is a compare-and-set, so two analysts saving the
     * same card cannot silently overwrite each other.
     */
    public async save(
        actorId: string,
        input: SaveRateCardInput,
    ): Promise<ReturnType<typeof toDraftView>> {
        const existing = await RateCardDraftModel.findOne({ singleton: "draft" }).exec();

        if (!existing) {
            if (input.version !== 0) {
                throw new ConflictError("There is no saved rate card yet. Reload and save again.");
            }
            const created = await RateCardDraftModel.create({
                singleton: "draft",
                currency: rate_card_currency,
                pmShareBps: input.pmShareBps ?? 0,
                rates: toRates(input.rates ?? {}),
                version: 1,
                updatedBy: new Types.ObjectId(actorId),
                updatedAt: new Date(),
            });
            await this.recordSave(actorId, created, 0);
            return toDraftView(created);
        }

        const updated = await RateCardDraftModel.findOneAndUpdate(
            { singleton: "draft", version: input.version },
            {
                $set: {
                    ...(input.rates !== undefined && { rates: toRates(input.rates) }),
                    ...(input.pmShareBps !== undefined && { pmShareBps: input.pmShareBps }),
                    updatedBy: new Types.ObjectId(actorId),
                    updatedAt: new Date(),
                },
                $inc: { version: 1 },
            },
            { returnDocument: "after" },
        ).exec();

        if (!updated) {
            throw new ConflictError(
                "Someone else changed the rate card. Reload to get the latest version.",
                {
                    errors: [
                        {
                            field: "version",
                            message: `The current version is ${existing.version}.`,
                        },
                    ],
                },
            );
        }

        await this.recordSave(actorId, updated, input.version);
        return toDraftView(updated);
    }

    /**
     * Publish the draft. An all-zero card is refused: it would price every project at nothing and look like a
     * successful publish.
     */
    public async publish(
        actorId: string,
        input: PublishRateCardInput,
    ): Promise<ReturnType<typeof toVersionEntry>> {
        const draft = await RateCardDraftModel.findOne({ singleton: "draft" }).exec();
        if (!draft) {
            throw new ValidationError([
                { field: "draft", message: "Save the rate card before publishing it." },
            ]);
        }
        const rates = toRates(draft.rates);
        if (rate_card_roles.every((role) => (rates[role] ?? 0) === 0)) {
            throw new ValidationError([
                {
                    field: "rates",
                    message: "Set at least one hourly rate before publishing.",
                },
            ]);
        }

        const checksum = checksumOf(draft.currency, draft.pmShareBps, rates);
        const latest = await RateCardVersionModel.findOne().sort({ version: -1 }).exec();
        const version = (latest?.version ?? 0) + 1;

        let created: RateCardVersionDoc;
        try {
            created = await RateCardVersionModel.create({
                version,
                currency: draft.currency,
                pmShareBps: draft.pmShareBps,
                rates,
                checksum,
                note: input.note ?? null,
                publishedBy: new Types.ObjectId(actorId),
                publishedAt: new Date(),
            });
        } catch (error) {
            if ((error as { code?: number }).code === 11000) {
                throw new ConflictError(
                    "Someone else published at the same moment. Reload to see the new version.",
                );
            }
            throw error;
        }

        await this.audit.record({
            event: "rate_card.published",
            actorId,
            targetType: "rate_card",
            targetId: created._id.toString(),
            metadata: { version: created.version, checksum: created.checksum },
        });
        return toVersionEntry(created);
    }

    private async recordSave(
        actorId: string,
        row: RateCardDraftDoc,
        fromVersion: number,
    ): Promise<void> {
        await this.audit.record({
            event: "rate_card.updated",
            actorId,
            targetType: "rate_card",
            targetId: row._id.toString(),
            metadata: { version: row.version, fromVersion },
        });
    }
}

export const rateCardService = new RateCardService();
