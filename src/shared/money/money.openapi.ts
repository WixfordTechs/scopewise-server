import { z } from "zod";
import type { OpenApiDocument } from "@shared/openapi/openapi.document.js";
import { supported_currencies } from "@shared/money/currency.js";

/**
 * Money components for the generated contract (X-FIN-04).
 *
 * Amounts are integers in the currency's minor unit; the exponent is read from
 * the currency registry, so a new currency needs no change here.
 */
export const registerMoneySchemas = (doc: OpenApiDocument): void => {
    const currency = doc.registry.register(
        "Currency",
        z.enum(supported_currencies).openapi({
            description:
                "ISO-4217 code. Launch scope is BDT only; unsupported codes are rejected by validation.",
        }),
    );

    doc.registry.register(
        "Money",
        z
            .strictObject({
                amount_minor: z.number().int().openapi({
                    format: "int64",
                    description:
                        "Amount in the currency's minor unit (BDT 125.50 → 12550). A safe integer; never a float and never a decimal string.",
                    example: 12550,
                }),
                currency,
            })
            .openapi({
                description:
                    "Money value. Minor units and the currency code are stored together so no amount is currency-less.",
            }),
    );

    doc.registry.register(
        "CurrencyDefinition",
        z
            .object({
                code: currency,
                exponent: z.number().int().min(0).max(4).openapi({
                    description: "Minor-unit exponent (BDT: 2).",
                    example: 2,
                }),
                name: z.string(),
                symbol: z.string(),
            })
            .openapi({
                description: "Currency metadata: code, minor-unit exponent, name and symbol.",
            }),
    );
};
