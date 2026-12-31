import { z } from "zod";
import {
    payment_intent_kinds,
    payment_intent_statuses,
} from "@modules/money/models/payment-intent.model.js";
import {
    payment_environments,
    payment_provider_id_pattern,
} from "@modules/money/payment.constants.js";

const iso = z.iso.datetime();
const provider_id = z
    .string()
    .trim()
    .regex(payment_provider_id_pattern, "Invalid payment provider.");

/** Optional provider choice on initiation; omitted means the configured default (deterministic). */
export const initiatePaymentSchema = z.object({ provider: provider_id.optional() }).strict();

/** Verification takes the saved provider reference; provider is optional but must match the intent when sent. */
export const verifyPaymentSchema = z
    .object({
        providerOrderId: z
            .string()
            .trim()
            .regex(/^[A-Za-z0-9_-]{4,120}$/, "Invalid payment reference."),
        provider: provider_id.optional(),
    })
    .strict();

export const paymentProviderSummarySchema = z
    .object({
        id: provider_id,
        displayName: z.string(),
        environment: z.enum(payment_environments),
        configured: z.boolean(),
        isDefault: z.boolean(),
        capabilities: z
            .object({
                initiation: z.boolean(),
                verification: z.boolean(),
                cancellation: z.boolean(),
                webhooks: z.boolean(),
                currencies: z.array(z.string()),
                sandboxOnly: z.boolean(),
            })
            .strict(),
    })
    .strict();

export const paymentViewSchema = z
    .object({
        id: z.string(),
        /** What this intent pays for: a milestone, a subscription period or a sponsorship campaign. */
        kind: z.enum(payment_intent_kinds),
        subjectKey: z.string(),
        projectId: z.string().nullable(),
        milestoneId: z.string().nullable(),
        campaignId: z.string().nullable(),
        subscriptionPeriodStart: iso.nullable(),
        provider: provider_id,
        environment: z.enum(payment_environments),
        orderId: z.string(),
        providerOrderId: z.string().nullable(),
        amountMinor: z.number().int(),
        currency: z.literal("BDT"),
        status: z.enum(payment_intent_statuses),
        /** This is a sandbox test record and never a real-money receipt. */
        sandbox: z.literal(true),
        realMoneyReceived: z.literal(false),
        /**
         * True only in development when PAYMENT_SANDBOX_SETTLE=yes: a verified sandbox payment funds its
         * milestone like a test card in a provider's test mode. The screen says so instead of claiming it
         * never funds anything.
         */
        sandboxSettle: z.boolean(),
        checkoutUrl: z.string().nullable(),
        providerTransactionId: z.string().nullable(),
        paymentMethod: z.string().nullable(),
        providerCode: z.string().nullable(),
        failureReason: z.string().nullable(),
        createdAt: iso,
        initiatedAt: iso.nullable(),
        verifiedAt: iso.nullable(),
        failedAt: iso.nullable(),
        cancelledAt: iso.nullable(),
    })
    .strict();

export const projectPaymentsSchema = z
    .object({
        providers: z.array(paymentProviderSummarySchema),
        defaultProviderId: z.string().nullable(),
        agreementLocked: z.boolean(),
        /**
         * True only in development when PAYMENT_SANDBOX_SETTLE=yes: a verified sandbox payment funds the
         * milestone like a test card in a provider's test mode. The screen says so rather than claiming a
         * sandbox payment never funds anything.
         */
        sandboxSettle: z.boolean(),
        payments: z.array(paymentViewSchema),
    })
    .strict();

export type PaymentView = z.infer<typeof paymentViewSchema>;
export type ProjectPaymentsView = z.infer<typeof projectPaymentsSchema>;
export type PaymentProviderSummaryView = z.infer<typeof paymentProviderSummarySchema>;
