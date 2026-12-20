import { z } from "zod";
import { payment_intent_statuses } from "@modules/money/models/payment-intent.model.js";

const iso = z.iso.datetime();

/** Body of the sandbox verification call. The browser reference only locates our saved intent. */
export const verifyShurjopayPaymentSchema = z
    .object({
        providerOrderId: z
            .string()
            .trim()
            .regex(/^[A-Za-z0-9_-]{4,120}$/, "Invalid payment reference."),
    })
    .strict();

export const paymentViewSchema = z
    .object({
        id: z.string(),
        projectId: z.string(),
        milestoneId: z.string(),
        provider: z.literal("shurjopay"),
        environment: z.literal("sandbox"),
        orderId: z.string(),
        providerOrderId: z.string().nullable(),
        amountMinor: z.number().int(),
        currency: z.literal("BDT"),
        status: z.enum(payment_intent_statuses),
        /** This is a sandbox test record and never a real-money receipt. */
        sandbox: z.literal(true),
        realMoneyReceived: z.literal(false),
        checkoutUrl: z.string().nullable(),
        bankTransactionId: z.string().nullable(),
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
        provider: z
            .object({
                id: z.literal("shurjopay"),
                environment: z.literal("sandbox"),
                configured: z.boolean(),
            })
            .strict(),
        agreementLocked: z.boolean(),
        payments: z.array(paymentViewSchema),
    })
    .strict();

export type PaymentView = z.infer<typeof paymentViewSchema>;
export type ProjectPaymentsView = z.infer<typeof projectPaymentsSchema>;
