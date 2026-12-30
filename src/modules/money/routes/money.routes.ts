import type { ClientSession } from "mongoose";
import { Router, type Request } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { emptyBodySchema } from "@modules/marketplace/marketplace.schemas.js";
import {
    payoutNoteSchema,
    resolveSchema,
    scheduleFeeSchema,
    settlementCreateSchema,
    statementImportSchema,
    statementRowsQuerySchema,
    statementSchema,
} from "@modules/money/money.schemas.js";
import { feeService } from "@modules/money/services/fee.service.js";
import { moneyService } from "@modules/money/services/money.service.js";
import { reconciliationService } from "@modules/money/services/reconciliation.service.js";
import { revenueService } from "@modules/money/services/revenue.service.js";
import { RefundModel } from "@modules/money/models/refund.model.js";
import { PaymentIntentModel } from "@modules/money/models/payment-intent.model.js";
import { payoutService } from "@modules/money/services/payout.service.js";
import { refundService } from "@modules/money/services/refund.service.js";
import { settlementService } from "@modules/money/services/settlement.service.js";
import { sponsorshipBillingService } from "@modules/money/services/sponsorship-billing.service.js";
import { statementImportService } from "@modules/money/services/statement-import.service.js";
import { subscriptionBillingService } from "@modules/money/services/subscription-billing.service.js";
import { activePaymentProviderRegistry } from "@modules/money/services/payment-provider-registry.js";
import { paymentLiveReadiness } from "@modules/money/services/payment-live-readiness.js";
import {
    moneySettingsService,
    saveMoneySettingsSchema,
} from "@modules/money/services/money-settings.service.js";
import { fundsQuerySchema } from "@modules/money/money.schemas.js";
import { ledgerService } from "@modules/money/services/ledger.service.js";
import { invoiceService } from "@modules/money/services/invoice.service.js";

/**
 * P8 staff routes. Viewing is `revenue` (finance, admin); fee versions are `fees`; every action that moves state in
 * the money ledger is `payouts` (admin only), per N-FIN-01 and SA-03. Each command is idempotent and audited.
 */
const staffOf = (req: Request): NonNullable<Request["staff"]> => {
    if (!req.staff) throw new UnauthorizedError("Authentication required");
    return req.staff;
};
const param = (req: Request, name: string): string => String(req.params[name] ?? "");

export const createMoneyRouter = (): Router => {
    const router = Router();
    const view = [requireBff(), authenticateStaff(), requirePermission("revenue")];
    const fees = [requireBff(), authenticateStaff(), requirePermission("fees")];
    const payouts = [requireBff(), authenticateStaff(), requirePermission("payouts")];

    const command = <T>(
        operationId: string,
        domainGuard: string,
        refType: string,
        message: string,
        run: (ctx: { req: Request; session: ClientSession }) => Promise<T>,
    ) =>
        idempotentCommand(
            { operationId, retentionClass: "financial", domainGuard },
            async ({ req, session }) => ({
                status: 200,
                message,
                data: await run({ req, session }),
                resourceRef: { type: refType, id: param(req, "id") || "none" },
            }),
        );

    router.get(
        "/funds",
        ...view,
        asyncHandler(async (req, res) => {
            const q = fundsQuerySchema.parse(req.query);
            ApiResponse.ok(
                res,
                await moneyService.snapshot(
                    undefined,
                    q.list && q.cursor ? { list: q.list, cursor: q.cursor } : undefined,
                ),
            );
        }),
    );
    router.get(
        "/revenue",
        ...view,
        asyncHandler(async (_req, res) => ApiResponse.ok(res, await revenueService.snapshot())),
    );
    router.get(
        "/payments",
        ...view,
        asyncHandler(async (_req, res) => {
            const now = new Date();
            const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
            const done = await RefundModel.aggregate<{ n: number }>([
                { $match: { status: "done", confirmedAt: { $gte: start } } },
                { $group: { _id: null, n: { $sum: "$amountMinor" } } },
            ]).exec();
            const registry = activePaymentProviderRegistry();
            const providers = registry.summaries();
            const intents = await PaymentIntentModel.find({})
                .sort({ createdAt: -1, _id: -1 })
                .limit(50)
                .lean()
                .exec();
            ApiResponse.ok(res, {
                providerConfigured: registry.enabled().length > 0,
                providers,
                payments: intents.map((row) => ({
                    id: row._id.toString(),
                    kind: row.kind,
                    subjectKey: row.subjectKey,
                    projectId: row.projectId?.toString() ?? null,
                    milestoneId: row.milestoneId?.toString() ?? null,
                    provider: row.provider,
                    environment: row.environment,
                    orderId: row.orderId,
                    providerOrderId: row.providerOrderId ?? null,
                    status: row.status,
                    amountMinor: row.amountMinor,
                    currency: row.currency,
                    // Every intent the service can create today is a sandbox test record.
                    sandbox: row.environment === "sandbox",
                    realMoneyReceived: false,
                    createdAt: row.createdAt.toISOString(),
                    verifiedAt: row.verifiedAt?.toISOString() ?? null,
                })),
                readiness: paymentLiveReadiness(),
                refundsThisMonthMinor: done[0]?.n ?? 0,
                subscriptions: await subscriptionBillingService.staffList(50),
                sponsorships: await sponsorshipBillingService.staffList(50),
                events: await refundService.staffList(undefined, undefined),
                invoices: await invoiceService.staffList(),
            });
        }),
    );
    router.get(
        "/money/settings",
        ...view,
        asyncHandler(async (_req, res) => ApiResponse.ok(res, await moneySettingsService.view())),
    );
    router.patch(
        "/money/settings",
        ...payouts,
        validateBody(saveMoneySettingsSchema),
        command(
            "money.settings.save",
            "Guarded by the settings version; a stale version is a 409.",
            "money_settings",
            "Money settings saved",
            ({ req, session }) =>
                moneySettingsService.save(staffOf(req), req.body as never, session),
        ),
    );
    router.get(
        "/fees",
        ...fees,
        asyncHandler(async (_req, res) => ApiResponse.ok(res, await feeService.snapshot())),
    );

    router.post(
        "/fees/schedule",
        ...fees,
        validateBody(scheduleFeeSchema),
        command(
            "fees.schedule",
            "A version number is allocated inside the transaction; the key replays the answer.",
            "fee_version",
            "Fee scheduled",
            ({ req, session }) => {
                const body = req.body as ReturnType<typeof scheduleFeeSchema.parse>;
                return feeService.schedule(
                    staffOf(req),
                    { ...body, effectiveFrom: new Date(body.effectiveFrom) },
                    session,
                );
            },
        ),
    );

    router.post(
        "/funds/:id/remind",
        ...payouts,
        validateBody(emptyBodySchema),
        command(
            "money.fund.remind",
            "One reminder a day by a dedupe key.",
            "fund",
            "Reminder sent",
            ({ req, session }) =>
                moneyService.remindClient(staffOf(req), param(req, "id"), session),
        ),
    );
    router.post(
        "/funds/release-run",
        ...payouts,
        validateBody(emptyBodySchema),
        command(
            "money.release.run",
            "Only held, submitted, undisputed funds past the window are settled, once each.",
            "fund",
            "Release run finished",
            ({ req, session }) => moneyService.runAutoReleaseNow(staffOf(req), session),
        ),
    );
    router.post(
        "/funds/sweep",
        ...payouts,
        validateBody(emptyBodySchema),
        command(
            "money.fees.sweep",
            "The unswept balance is moved once; a second sweep finds nothing.",
            "fund",
            "Fees swept",
            ({ req, session }) => moneyService.sweepFees(staffOf(req), session),
        ),
    );
    router.get(
        "/funds/refunds",
        ...view,
        asyncHandler(async (_req, res) =>
            ApiResponse.ok(res, { refunds: await refundService.staffList() }),
        ),
    );
    router.post(
        "/funds/refunds/:id/approve",
        ...payouts,
        validateBody(emptyBodySchema),
        command(
            "money.refund.approve",
            "A request is approved once; the fund settles in the same transaction.",
            "refund",
            "Refund approved",
            ({ req, session }) => refundService.approve(staffOf(req), param(req, "id"), session),
        ),
    );
    router.post(
        "/funds/refunds/:id/reject",
        ...payouts,
        validateBody(payoutNoteSchema),
        command(
            "money.refund.reject",
            "Only a requested refund is rejected.",
            "refund",
            "Refund rejected",
            ({ req, session }) =>
                refundService.reject(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as { note: string }).note,
                    session,
                ),
        ),
    );
    router.post(
        "/funds/refunds/:id/confirm",
        ...payouts,
        validateBody(emptyBodySchema),
        command(
            "money.refund.confirm",
            "A refund is executed once (DEMO_SIMULATED: no provider can refund).",
            "refund",
            "Refund executed (DEMO_SIMULATED)",
            ({ req, session }) =>
                refundService.executeSimulated(staffOf(req), param(req, "id"), session),
        ),
    );
    router.post(
        "/funds/refunds/:id/fail",
        ...payouts,
        validateBody(payoutNoteSchema),
        command(
            "money.refund.fail",
            "Only a refund in progress can fail; the money returns to the client's held balance.",
            "refund",
            "Refund failed",
            ({ req, session }) =>
                refundService.fail(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as { note: string }).note,
                    session,
                ),
        ),
    );
    router.post(
        "/funds/payouts/:id/send",
        ...payouts,
        validateBody(emptyBodySchema),
        command(
            "money.payout.send",
            "A payout leaves review once, by a guarded update and a unique ledger key.",
            "payout",
            "Payout approved",
            ({ req, session }) => moneyService.sendPayout(staffOf(req), param(req, "id"), session),
        ),
    );
    router.post(
        "/funds/payouts/:id/reject",
        ...payouts,
        validateBody(payoutNoteSchema),
        command(
            "money.payout.reject",
            "Only a payout in review is rejected.",
            "payout",
            "Payout rejected",
            ({ req, session }) =>
                moneyService.rejectPayout(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as { note: string }).note,
                    session,
                ),
        ),
    );
    router.post(
        "/funds/payouts/:id/ask",
        ...payouts,
        validateBody(emptyBodySchema),
        command(
            "money.payout.ask",
            "A question to the agency; harmless to repeat.",
            "payout",
            "Question sent",
            ({ req, session }) => moneyService.askAgency(staffOf(req), param(req, "id"), session),
        ),
    );
    router.post(
        "/funds/payouts/:id/paid",
        ...payouts,
        validateBody(emptyBodySchema),
        command(
            "money.payout.paid",
            "A sent payout is executed once through the payout port (DEMO_SIMULATED).",
            "payout",
            "Payout executed (DEMO_SIMULATED)",
            async ({ req, session }) => {
                await payoutService.execute(staffOf(req), param(req, "id"), session);
                return moneyService.snapshot(session);
            },
        ),
    );
    router.post(
        "/funds/payouts/:id/fail",
        ...payouts,
        validateBody(payoutNoteSchema),
        command(
            "money.payout.fail",
            "Only a sent payout can fail; the money is owed to the agency again.",
            "payout",
            "Payout failed",
            async ({ req, session }) => {
                await payoutService.fail(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as { note: string }).note,
                    session,
                );
                return moneyService.snapshot(session);
            },
        ),
    );
    router.post(
        "/funds/payouts/:id/retry",
        ...payouts,
        validateBody(emptyBodySchema),
        command(
            "money.payout.retry",
            "Only a failed payout returns to review.",
            "payout",
            "Payout returned to review",
            async ({ req, session }) => {
                await payoutService.retry(staffOf(req), param(req, "id"), session);
                return moneyService.snapshot(session);
            },
        ),
    );

    // ---- settlements (F-08) ----
    router.get(
        "/settlements",
        ...view,
        asyncHandler(async (_req, res) =>
            ApiResponse.ok(res, { settlements: await settlementService.list() }),
        ),
    );
    router.post(
        "/settlements",
        ...payouts,
        validateBody(settlementCreateSchema),
        command(
            "money.settlement.create",
            "One record per agency per period; a replay returns the stored record.",
            "settlement",
            "Settlement recorded",
            ({ req, session }) => {
                const body = req.body as {
                    agencyId: string;
                    periodStart: string;
                    periodEnd: string;
                };
                return settlementService.create(
                    staffOf(req),
                    {
                        agencyId: body.agencyId,
                        periodStart: new Date(body.periodStart),
                        periodEnd: new Date(body.periodEnd),
                    },
                    session,
                );
            },
        ),
    );
    router.post(
        "/settlements/:id/confirm",
        ...payouts,
        validateBody(emptyBodySchema),
        command(
            "money.settlement.confirm",
            "A draft settlement is confirmed once.",
            "settlement",
            "Settlement confirmed",
            ({ req, session }) =>
                settlementService.confirm(staffOf(req), param(req, "id"), session),
        ),
    );
    router.post(
        "/settlements/:id/void",
        ...payouts,
        validateBody(payoutNoteSchema),
        command(
            "money.settlement.void",
            "Only a draft settlement is voided.",
            "settlement",
            "Settlement voided",
            ({ req, session }) =>
                settlementService.void(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as { note: string }).note,
                    session,
                ),
        ),
    );

    // ---- provider statement import and reconciliation (F-11) ----
    router.get(
        "/statements",
        ...view,
        asyncHandler(async (_req, res) =>
            ApiResponse.ok(res, await statementImportService.imports()),
        ),
    );
    router.post(
        "/statements/import",
        ...payouts,
        validateBody(statementImportSchema),
        command(
            "money.statement.import",
            "A re-import is safe: the same rows become duplicates and are never matched twice.",
            "statement_import",
            "Statement imported",
            ({ req, session }) =>
                statementImportService.import(
                    staffOf(req),
                    req.body as {
                        fileName: string;
                        provider: string;
                        csv: string;
                        environment?: "sandbox" | "live";
                        synthetic?: boolean;
                    },
                    session,
                ),
        ),
    );
    router.get(
        "/statements/:id",
        ...view,
        asyncHandler(async (req, res) => {
            const query = statementRowsQuerySchema.parse(req.query);
            ApiResponse.ok(res, await statementImportService.detail(param(req, "id"), query.state));
        }),
    );
    router.post(
        "/statements/:id/rows/:rowId/review",
        ...payouts,
        validateBody(payoutNoteSchema),
        command(
            "money.statement.review",
            "A row is reviewed once; the state is evidence and never changes.",
            "statement_row",
            "Statement row reviewed",
            ({ req, session }) =>
                statementImportService.reviewRow(
                    staffOf(req),
                    param(req, "id"),
                    String(req.params.rowId ?? ""),
                    (req.body as { note: string }).note,
                    session,
                ),
        ),
    );

    router.post(
        "/funds/reconciliation/statement",
        ...view,
        validateBody(statementSchema),
        command(
            "money.statement.record",
            "A statement is an append; a replay returns the stored answer.",
            "reconciliation",
            "Statement recorded",
            async ({ req, session }) => {
                const body = req.body as { balanceMinor: number; asOf: string; note: string };
                await reconciliationService.recordStatement(
                    staffOf(req),
                    { ...body, asOf: new Date(body.asOf) },
                    session,
                );
                return moneyService.snapshot(session);
            },
        ),
    );
    router.post(
        "/funds/reconciliation/:id/resolve",
        ...view,
        validateBody(resolveSchema),
        command(
            "money.discrepancy.resolve",
            "An open discrepancy is resolved once.",
            "reconciliation",
            "Discrepancy resolved",
            async ({ req, session }) => {
                await reconciliationService.resolve(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as { note: string }).note,
                    session,
                );
                return moneyService.snapshot(session);
            },
        ),
    );
    void ledgerService;
    return router;
};
