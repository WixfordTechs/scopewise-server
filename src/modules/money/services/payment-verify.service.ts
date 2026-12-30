import { logger } from "@utils/logger.js";
import { paymentService } from "@modules/money/services/payment.service.js";
import { sponsorshipBillingService } from "@modules/money/services/sponsorship-billing.service.js";
import { subscriptionBillingService } from "@modules/money/services/subscription-billing.service.js";
import type { PaymentView } from "@modules/money/payment.schemas.js";

/**
 * Verifies a payment and then applies it to the business record it paid for.
 *
 * Milestone intents are applied by the settlement bridge inside `PaymentService` (D-M14-01). A subscription
 * period and a sponsorship campaign are applied here, after verification, so a verified payment always moves
 * the record it belongs to. A failure in the second step never turns a verified payment into an error
 * response: the intent is already verified and the apply step is idempotent.
 */
export const verifyPaymentAndApply = async (
    payerId: string,
    providerOrderId: string,
    provider?: string,
): Promise<PaymentView> => {
    const view = await paymentService.verifyPayment(payerId, providerOrderId, provider);
    if (view.status !== "verified") return view;
    if (view.kind === "subscription_sandbox") {
        try {
            await subscriptionBillingService.applyVerified(view.id);
        } catch (error) {
            logger.error(
                { err: error, intent: view.id },
                "subscription payment apply failed after verification",
            );
        }
    }
    if (view.kind === "sponsorship_sandbox") {
        try {
            await sponsorshipBillingService.applyVerified(view.id);
        } catch (error) {
            logger.error(
                { err: error, intent: view.id },
                "sponsorship payment apply failed after verification",
            );
        }
    }
    return view;
};
