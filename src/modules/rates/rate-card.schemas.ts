import { z } from "zod";
import { amountMinorSchema } from "@shared/money/money.js";
import {
    rate_card_amount_max,
    rate_card_note_length,
    rate_card_pm_share_max_bps,
    rate_card_roles,
    rate_card_versions_page_max,
    rate_card_versions_page_size,
} from "@modules/rates/rate-card.constants.js";

/**
 * Platform rate-card shapes (M9-T04).
 *
 * Amounts arrive as integer minor units (X-FIN-04: never floats, never decimal strings) and are bounded by a
 * typo guard, not a price ceiling. `version: 0` means "there is no draft yet, create it" — the compare-and-set
 * then reads naturally: a stale save is a version the row no longer has.
 */

const role = z.enum(rate_card_roles);

const amount = amountMinorSchema
    .min(0)
    .max(
        rate_card_amount_max,
        "That rate looks like a typo. It exceeds the guard of BDT 100,000 an hour.",
    );

export const rateCardRatesSchema = z
    .object(
        Object.fromEntries(rate_card_roles.map((key) => [key, amount])) as Record<
            (typeof rate_card_roles)[number],
            typeof amount
        >,
    )
    .strict();

export const saveRateCardSchema = z
    .object({
        /** 0 creates the draft; any other value must match the row or the save is a conflict. */
        version: z.number().int().min(0),
        rates: rateCardRatesSchema.optional(),
        pmShareBps: z.number().int().min(0).max(rate_card_pm_share_max_bps).optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
        if (value.rates === undefined && value.pmShareBps === undefined) {
            ctx.addIssue({
                code: "custom",
                path: ["rates"],
                message: "Change a rate or the PM share, or cancel.",
            });
        }
    });

export const publishRateCardSchema = z
    .object({
        note: z
            .string()
            .trim()
            .min(rate_card_note_length.min)
            .max(rate_card_note_length.max)
            .optional(),
    })
    .strict();

export const rateCardVersionsQuerySchema = z
    .object({
        limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(rate_card_versions_page_max)
            .default(rate_card_versions_page_size),
    })
    .strict();

export const rateCardRoleSchema = role;

export const rateCardDraftSchema = z
    .object({
        currency: z.string(),
        /** The minor-unit exponent from the currency registry, so a client never assumes 2 (X-FIN-04 (3)). */
        exponent: z.number().int().min(0).max(4),
        rates: rateCardRatesSchema,
        pmShareBps: z.number().int(),
        version: z.number().int().min(1),
        updatedAt: z.iso.datetime(),
        /** True when this is the shape a first save would create, so the screen can say "not set yet". */
        isSet: z.boolean(),
    })
    .strict();

export const rateCardVersionEntrySchema = z
    .object({
        version: z.number().int().min(1),
        currency: z.string(),
        exponent: z.number().int().min(0).max(4),
        pmShareBps: z.number().int(),
        rates: rateCardRatesSchema,
        checksum: z.string(),
        note: z.string().nullable(),
        publishedAt: z.iso.datetime(),
        publishedBy: z.string(),
    })
    .strict();

export const rateCardSnapshotSchema = z
    .object({
        draft: rateCardDraftSchema,
        published: rateCardVersionEntrySchema.nullable(),
        hasUnpublishedChanges: z.boolean(),
        roles: z.array(z.object({ key: rateCardRoleSchema, label: z.string() }).strict()),
        /** N-RATE-01 (half up) is approved: true once the server prices the share; clients still never compute it. */
        pmShareComputable: z.boolean(),
    })
    .strict();

export type SaveRateCardInput = z.infer<typeof saveRateCardSchema>;
export type PublishRateCardInput = z.infer<typeof publishRateCardSchema>;
export type RateCardVersionsQuery = z.infer<typeof rateCardVersionsQuerySchema>;

/* ---------------------- agency-owned rate card (N-RATE-02) ---------------------- */

/** A role the agency does not offer is sent as 0; at least one role must be priced. */
export const saveAgencyRateCardSchema = z
    .object({
        /** 0 = no card yet; otherwise the version this save was made from (compare-and-set). */
        version: z.number().int().min(0),
        rates: rateCardRatesSchema,
    })
    .strict()
    .superRefine((value, ctx) => {
        if (rate_card_roles.every((key) => value.rates[key] === 0)) {
            ctx.addIssue({
                code: "custom",
                path: ["rates"],
                message: "Set a rate for at least one role.",
            });
        }
    });

export const agencyRateEntrySchema = z
    .object({
        version: z.number().int().min(1),
        rates: rateCardRatesSchema,
        savedAt: z.iso.datetime(),
    })
    .strict();

export const agencyRateCardSchema = z
    .object({
        currency: z.string(),
        exponent: z.number().int().min(0).max(4),
        /** 0 when the agency has not saved a card yet. */
        version: z.number().int().min(0),
        current: agencyRateEntrySchema.nullable(),
        history: z.array(agencyRateEntrySchema),
        roles: z.array(z.object({ key: rateCardRoleSchema, label: z.string() }).strict()),
    })
    .strict();

export type SaveAgencyRateCardInput = z.infer<typeof saveAgencyRateCardSchema>;
