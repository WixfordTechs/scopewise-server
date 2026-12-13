import { supported_currencies } from "@shared/money/currency.js";

/**
 * Reusable Mongoose paths for an embedded money value.
 *
 * One consistent representation is stored (X-FIN-04): an integer minor-unit
 * amount plus the ISO-4217 code. `Number` maps to BSON int64/double and is
 * exact for every safe integer, so no Decimal128 is used.
 *
 * @example
 * const invoiceSchema = new Schema({ total: money_fields });
 */
export const money_fields = {
    amount_minor: {
        type: Number,
        required: true,
        validate: {
            validator: (value: unknown): boolean =>
                typeof value === "number" && Number.isSafeInteger(value),
            message: "amount_minor must be a safe integer",
        },
    },
    currency: {
        type: String,
        required: true,
        enum: [...supported_currencies],
    },
} as const satisfies Record<string, unknown>;
