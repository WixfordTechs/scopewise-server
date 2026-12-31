import type { ClientSession } from "mongoose";
import { logger } from "@utils/logger.js";
import { withTransaction, type TransactionWork } from "@shared/database/transaction.js";
import { moneyService } from "@modules/money/services/money.service.js";
import type { PaymentIntentDoc } from "@modules/money/models/payment-intent.model.js";
import { env } from "@config/env.js";
import {
    paymentLiveReadiness,
    type PaymentReadinessSource,
} from "@modules/money/services/payment-live-readiness.js";

/**
 * Payment → money bridge.
 *
 * A verified payment is not money until it is recorded: `moneyService.recordFunding` creates the fund and
 * posts the ledger (`partner_cash` debit / `client_held` credit), idempotently per `partnerRef`.
 *
 * The bridge is deliberately narrow and fail-closed:
 * - a **sandbox** intent never settles (it would write a fund for money that does not exist);
 * - a **live** intent settles only when the live gate (`paymentLiveReadiness()`) is satisfied *for that
 *   provider id*, which requires the partner contract, the written legal clearance, the KYC/AML
 *   confirmation, the approved fee and invoice configuration and the owner's live activation (D-M14-01).
 *
 * Today the gate is blocked, so this service answers `not_authorized` and writes nothing. The path is
 * implemented and tested now so production activation is configuration, not new code.
 */
export type PaymentSettlementOutcome =
    | { readonly kind: "sandbox_only" }
    | { readonly kind: "not_authorized"; readonly missing: readonly string[] }
    | { readonly kind: "settled"; readonly fundId: string };

export type RecordFundingFn = (
    input: { milestoneId: string; partnerRef: string; via: string },
    session: ClientSession,
) => Promise<string>;

export interface PaymentSettlementDeps {
    readonly recordFunding?: RecordFundingFn;
    readonly readiness?: () => ReturnType<typeof paymentLiveReadiness>;
    readonly inTransaction?: <T>(work: TransactionWork<T>) => Promise<T>;
    /** Development only: a verified sandbox payment may fund its milestone (PAYMENT_SANDBOX_SETTLE). */
    readonly sandboxSettle?: () => boolean;
}

/** Deterministic, provider-neutral reference so a replayed verification cannot fund twice. */
export const settlementPartnerRef = (intent: {
    readonly provider: string;
    readonly providerOrderId?: string | null;
    readonly orderId: string;
}): string => `payment:${intent.provider}:${intent.providerOrderId ?? intent.orderId}`;

export class PaymentSettlementService {
    private readonly recordFunding: RecordFundingFn;
    private readonly readiness: () => ReturnType<typeof paymentLiveReadiness>;
    private readonly inTransaction: <T>(work: TransactionWork<T>) => Promise<T>;
    private readonly sandboxSettle: () => boolean;

    constructor(deps: PaymentSettlementDeps = {}) {
        this.recordFunding =
            deps.recordFunding ?? ((input, session) => moneyService.recordFunding(input, session));
        this.readiness = deps.readiness ?? (() => paymentLiveReadiness());
        this.inTransaction = deps.inTransaction ?? ((work) => withTransaction(work));
        this.sandboxSettle =
            deps.sandboxSettle ?? (() => env.PAYMENT_SANDBOX_SETTLE === "yes" && !env.isProduction);
    }

    /** Settles a verified live payment; returns the outcome and never moves money on its own. */
    public async settleVerified(
        intent: Pick<
            PaymentIntentDoc,
            "environment" | "status" | "provider" | "providerOrderId" | "orderId" | "milestoneId"
        >,
    ): Promise<PaymentSettlementOutcome> {
        if (intent.status !== "verified") return { kind: "sandbox_only" };
        let missing: readonly string[] = [];
        if (intent.environment === "live") {
            const readiness = this.readiness();
            if (!readiness.liveAuthorized || readiness.activatedProviderId !== intent.provider) {
                logger.warn(
                    { provider: intent.provider, missing: readiness.missing },
                    "live payment verified but settlement is not authorised",
                );
                return { kind: "not_authorized", missing: readiness.missing };
            }
            missing = readiness.missing;
        } else if (!(intent.environment === "sandbox" && this.sandboxSettle())) {
            // Without the development switch a sandbox payment never funds anything (the default).
            return { kind: "sandbox_only" };
        }
        const milestoneId = intent.milestoneId;
        if (!milestoneId) {
            logger.warn(
                { orderId: intent.orderId },
                "a verified payment has no milestone to settle",
            );
            return { kind: "not_authorized", missing };
        }
        const partnerRef = settlementPartnerRef(intent);
        const fundId = await this.inTransaction((session) =>
            this.recordFunding(
                {
                    milestoneId: milestoneId.toString(),
                    partnerRef,
                    via: `payment:${intent.provider}`,
                },
                session,
            ),
        );
        return { kind: "settled", fundId };
    }

    /** Read-only readiness view used by the admin payment screen. */
    public readinessReport(
        source?: PaymentReadinessSource,
    ): ReturnType<typeof paymentLiveReadiness> {
        return paymentLiveReadiness(source);
    }
}

export const paymentSettlementService = new PaymentSettlementService();
