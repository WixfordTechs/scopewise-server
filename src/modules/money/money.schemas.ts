import { z } from "zod";
import {
    fee_regions,
    fee_taxes,
    revenue_streams,
    release_hows,
} from "@modules/money/money.constants.js";

const iso = z.iso.datetime();
const reason = z.string().trim().min(5, "Give a reason of at least 5 characters.").max(500);

export const scheduleFeeSchema = z
    .object({
        category: z.enum(revenue_streams),
        /** Basis points for the transaction fee (100 = 1 %), BDT minor units for the others. */
        value: z.number().int().min(0).max(10_000_000),
        effectiveFrom: iso,
        tax: z.enum(fee_taxes),
        region: z.enum(fee_regions),
        keepExisting: z.boolean(),
    })
    .strict()
    .refine((v) => v.category !== "transaction" || v.value <= 10_000, {
        message: "A percentage fee cannot be above 100 percent.",
        path: ["value"],
    });
export const payoutNoteSchema = z.object({ note: reason }).strict();
export const statementSchema = z
    .object({
        balanceMinor: z.number().int().min(0),
        asOf: iso,
        note: z.string().trim().max(300).default(""),
    })
    .strict();
export const resolveSchema = z.object({ note: reason }).strict();

const feeVersion = z
    .object({
        version: z.number().int(),
        kind: z.enum(["percent", "fixed"]),
        value: z.number().int(),
        unit: z.string(),
        effectiveFrom: iso,
        tax: z.enum(fee_taxes),
        region: z.enum(fee_regions),
        keepExisting: z.boolean(),
        createdBy: z.string(),
    })
    .strict();
export const feesSnapshotSchema = z
    .object({
        fees: z
            .object(Object.fromEntries(revenue_streams.map((s) => [s, z.array(feeVersion)])))
            .strict(),
    })
    .strict();

const check = z
    .object({ tone: z.enum(["ok", "warn", "block"]), title: z.string(), detail: z.string() })
    .strict();
export const fundsSnapshotSchema = z
    .object({
        /** A cursor for the next page of each list, or null when it is the last page. */
        next: z
            .object({
                funds: z.string().nullable(),
                payouts: z.string().nullable(),
                refunds: z.string().nullable(),
            })
            .strict(),
        funds: z.array(
            z
                .object({
                    id: z.string(),
                    projectId: z.string(),
                    project: z.string(),
                    client: z.string(),
                    agency: z.string(),
                    milestone: z.number().int(),
                    scope: z.string(),
                    amountMinor: z.number().int(),
                    via: z.string(),
                    fundedAt: iso,
                    submittedAt: iso.nullable(),
                    autoReleaseAt: iso.nullable(),
                    releasedAt: iso.nullable(),
                    releaseHow: z.enum(release_hows).nullable(),
                    splitPercent: z.number().int().nullable(),
                    refundedMinor: z.number().int(),
                    feeMinor: z.number().int(),
                    status: z.enum([
                        "held",
                        "submitted",
                        "changes",
                        "dispute",
                        "released",
                        "refunded",
                    ]),
                })
                .strict(),
        ),
        payouts: z.array(
            z
                .object({
                    id: z.string(),
                    agency: z.string(),
                    agencyId: z.string(),
                    amountMinor: z.number().int(),
                    method: z.string(),
                    accountName: z.string(),
                    businessName: z.string(),
                    methodVerified: z.boolean(),
                    openFlag: z.string().nullable(),
                    requestedAt: iso,
                    status: z.enum(["review", "sent", "paid", "failed", "rejected"]),
                    sentAt: iso.nullable(),
                    paidAt: iso.nullable(),
                    approvedBy: z.string().nullable(),
                    reason: z.string().nullable(),
                    askedAt: iso.nullable(),
                    checks: z.array(check),
                })
                .strict(),
        ),
        refunds: z.array(
            z
                .object({
                    id: z.string(),
                    fundId: z.string(),
                    project: z.string(),
                    client: z.string(),
                    milestone: z.string(),
                    amountMinor: z.number().int(),
                    to: z.string(),
                    why: z.string(),
                    at: iso,
                    status: z.enum(["processing", "done"]),
                })
                .strict(),
        ),
        agencyBalances: z.array(
            z
                .object({ agencyId: z.string(), agency: z.string(), owedMinor: z.number().int() })
                .strict(),
        ),
        feeUnsweptMinor: z.number().int(),
        held: z
            .object({
                clientMinor: z.number().int(),
                owedMinor: z.number().int(),
                payoutInTransitMinor: z.number().int(),
                refundInTransitMinor: z.number().int(),
            })
            .strict(),
        minimumPayoutMinor: z.number().int(),
        reconciliation: z
            .object({
                expectedCashMinor: z.number().int(),
                integrityOk: z.boolean(),
                statementMinor: z.number().int().nullable(),
                statementAsOf: iso.nullable(),
                lastRunDay: z.string().nullable(),
                lastRunStatus: z.enum(["no_statement", "ok", "discrepancy"]).nullable(),
                openDiscrepancy: z
                    .object({ id: z.string(), day: z.string(), differenceMinor: z.number().int() })
                    .strict()
                    .nullable(),
            })
            .strict(),
    })
    .strict();

export const revenueSnapshotSchema = z
    .object({
        months: z.array(z.string()),
        streams: z.array(
            z
                .object({
                    key: z.enum(revenue_streams),
                    label: z.string(),
                    description: z.string(),
                    values: z.array(z.number().int()),
                })
                .strict(),
        ),
        ledger: z.array(
            z
                .object({
                    id: z.string(),
                    stream: z.enum(revenue_streams),
                    description: z.string(),
                    amountMinor: z.number().int(),
                    at: iso,
                    reversal: z.boolean(),
                })
                .strict(),
        ),
        nonRevenue: z.array(
            z
                .object({ key: z.string(), label: z.string(), values: z.array(z.number().int()) })
                .strict(),
        ),
    })
    .strict();

export const invoiceViewSchema = z
    .object({
        id: z.string(),
        number: z.string(),
        kind: z.enum(["invoice", "credit_note"]),
        projectId: z.string(),
        fundId: z.string().nullable(),
        invoiceId: z.string().nullable(),
        milestoneNumber: z.number().int().nullable(),
        billedTo: z.string(),
        purpose: z.string(),
        amountMinor: z.number().int(),
        netMinor: z.number().int(),
        vatMinor: z.number().int(),
        vatRateBps: z.number().int(),
        vatLabel: z.string(),
        issuer: z.string(),
        issuerBin: z.string(),
        status: z.enum(["paid", "credited"]),
        issuedAt: iso,
    })
    .strict();

export const invoiceListSchema = z.object({ invoices: z.array(invoiceViewSchema) }).strict();

/** One stored payment intent as the admin screen sees it. `sandbox` marks test records. */
export const paymentIntentStaffSchema = z
    .object({
        id: z.string(),
        projectId: z.string(),
        milestoneId: z.string(),
        provider: z.string(),
        environment: z.enum(["sandbox", "live"]),
        orderId: z.string(),
        providerOrderId: z.string().nullable(),
        status: z.string(),
        amountMinor: z.number().int(),
        currency: z.string(),
        /** True for a sandbox test record; it never represents real money received. */
        sandbox: z.boolean(),
        realMoneyReceived: z.literal(false),
        createdAt: iso,
        verifiedAt: iso.nullable(),
    })
    .strict();

export const paymentProviderSummarySchema = z
    .object({
        id: z.string(),
        displayName: z.string(),
        environment: z.enum(["sandbox", "live"]),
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

/** What must still be supplied before live money may move (D-M14-01, conditional). */
export const paymentReadinessSchema = z
    .object({
        status: z.enum(["ready", "blocked"]),
        liveAuthorized: z.boolean(),
        activatedProviderId: z.string().nullable(),
        missing: z.array(z.string()),
        checks: z.array(
            z
                .object({
                    id: z.string(),
                    ok: z.boolean(),
                    owner: z.enum(["owner", "legal", "accountant", "engineering"]),
                    detail: z.string(),
                })
                .strict(),
        ),
    })
    .strict();

export const paymentsSnapshotSchema = z
    .object({
        providerConfigured: z.boolean(),
        providers: z.array(paymentProviderSummarySchema),
        payments: z.array(paymentIntentStaffSchema),
        readiness: paymentReadinessSchema,
        refundsThisMonthMinor: z.number().int(),
        subscriptions: z.array(z.object({ id: z.string() }).strict()),
        events: z.array(z.object({ id: z.string() }).strict()),
        invoices: z.array(invoiceViewSchema),
    })
    .strict();

/** Older funds, payouts or refunds: name the list and pass its `next` cursor. */
export const fundsQuerySchema = z
    .object({
        list: z.enum(["funds", "payouts", "refunds"]).optional(),
        cursor: z.string().trim().min(1).max(512).optional(),
    })
    .strict()
    .refine((q) => (q.list === undefined) === (q.cursor === undefined), {
        message: "Send list and cursor together.",
    });
