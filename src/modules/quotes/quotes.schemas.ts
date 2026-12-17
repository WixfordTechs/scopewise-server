import { z } from "zod";
import { quote_features_max, quote_statuses } from "@modules/quotes/quotes.constants.js";

const iso = z.iso.datetime();

const feature = z
    .object({
        name: z.string().trim().min(3, "Name each line in at least 3 characters.").max(200),
        amountMinor: z.number().int().min(1).max(100_000_000_000),
    })
    .strict();

/** Everything a quote states. The total is never sent: the server adds the lines up. */
export const quoteInputSchema = z
    .object({
        title: z
            .string()
            .trim()
            .min(5, "Give the quote a title of at least 5 characters.")
            .max(200),
        clientName: z.string().trim().min(2, "Who is the quote for?").max(120),
        clientCompany: z.string().trim().max(120).default(""),
        summary: z
            .string()
            .trim()
            .min(10, "Describe the work in at least 10 characters.")
            .max(2000),
        features: z.array(feature).min(1, "Add at least one line.").max(quote_features_max),
        note: z.string().trim().max(1000).default(""),
    })
    .strict();
/** An edit carries only what changes; a field left out keeps the value it had. */
export const quoteUpdateSchema = z
    .object({
        title: z
            .string()
            .trim()
            .min(5, "Give the quote a title of at least 5 characters.")
            .max(200)
            .optional(),
        clientName: z.string().trim().min(2, "Who is the quote for?").max(120).optional(),
        clientCompany: z.string().trim().max(120).optional(),
        summary: z
            .string()
            .trim()
            .min(10, "Describe the work in at least 10 characters.")
            .max(2000)
            .optional(),
        features: z
            .array(feature)
            .min(1, "Add at least one line.")
            .max(quote_features_max)
            .optional(),
        note: z.string().trim().max(1000).optional(),
    })
    .strict()
    .refine((value) => Object.keys(value).length > 0, { message: "Nothing to change." });

/** What the guest can do through the private link. */
export const quoteAnswerSchema = z
    .object({
        choice: z.enum(["confirm", "change"]),
        text: z.string().trim().max(1000).default(""),
    })
    .strict()
    .refine((value) => value.choice === "confirm" || value.text.length >= 10, {
        message: "Say what you would like to change, in at least 10 characters.",
        path: ["text"],
    });

const quoteVersionView = z
    .object({
        number: z.number().int(),
        title: z.string(),
        clientName: z.string(),
        clientCompany: z.string(),
        summary: z.string(),
        features: z.array(z.object({ name: z.string(), amountMinor: z.number().int() }).strict()),
        totalMinor: z.number().int(),
        note: z.string(),
        createdAt: iso,
    })
    .strict();

/** A quote as the agency sees it: every version, the status and the state of its private link. */
export const quoteViewSchema = z
    .object({
        id: z.string(),
        status: z.enum(quote_statuses),
        versions: z.array(quoteVersionView),
        currentVersion: z.number().int(),
        sentAt: iso.nullable(),
        reply: z
            .object({ choice: z.enum(["confirm", "change"]), text: z.string(), at: iso })
            .strict()
            .nullable(),
        link: z
            .object({
                live: z.boolean(),
                expiresAt: iso.nullable(),
                revokedAt: iso.nullable(),
            })
            .strict(),
        createdAt: iso,
    })
    .strict();

export const quoteListSchema = z
    .object({ quotes: z.array(quoteViewSchema), next: z.string().nullable() })
    .strict();

/** The private link's answer after a send or a revision: the one time the token itself is returned. */
export const quoteLinkSchema = z
    .object({ id: z.string(), link: z.string(), expiresAt: iso })
    .strict();

/** The quote as the guest reads it. It carries no ids, no agency internals and no other quotes. */
export const guestQuoteSchema = z
    .object({
        title: z.string(),
        clientName: z.string(),
        clientCompany: z.string(),
        summary: z.string(),
        features: z.array(z.object({ name: z.string(), amountMinor: z.number().int() }).strict()),
        totalMinor: z.number().int(),
        note: z.string(),
        version: z.number().int(),
        status: z.enum(quote_statuses),
        expiresAt: iso,
        agency: z.string(),
    })
    .strict();
