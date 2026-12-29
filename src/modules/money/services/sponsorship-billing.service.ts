import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { ConflictError, NotFoundError, PreconditionFailedError } from "@shared/errors/app.error.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";
import { CampaignModel } from "@modules/marketplace/models/sponsorship-campaign.model.js";
import { demo_simulated_label } from "@modules/money/money.constants.js";
import { PaymentIntentModel } from "@modules/money/models/payment-intent.model.js";
import { feeService, type FeeService } from "@modules/money/services/fee.service.js";
import { paymentService, type PaymentService } from "@modules/money/services/payment.service.js";
import type { PaymentView } from "@modules/money/payment.schemas.js";

/**
 * Sponsorship placement fee collection (M-04 / F-09).
 *
 * The fee is a one-off per campaign, so unlike a subscription it needs no schedule. The provider boundary is
 * the same: a sandbox checkout the agency starts itself, never an automatic charge. A verified sandbox
 * payment marks the campaign paid and sandbox-labelled; it does not represent real money received.
 */
export class SponsorshipBillingService {
    constructor(
        private readonly payments: PaymentService = paymentService,
        private readonly fees: FeeService = feeService,
        private readonly audit: AuditService = auditService,
    ) {}

    private async price(at: Date): Promise<number> {
        const version = await this.fees.activeFor("sponsorship", at);
        if (!version) {
            throw new PreconditionFailedError(
                "No sponsorship price is scheduled, so a payment cannot be priced.",
            );
        }
        return version.value;
    }

    /** Starts (or reuses) the sandbox checkout for the agency's open campaign. */
    public async startPayment(
        agencyId: string,
        context: { readonly ip: string; readonly provider?: string | undefined },
    ): Promise<PaymentView> {
        const id = new Types.ObjectId(agencyId);
        const campaign = await CampaignModel.findOne({
            agencyId: id,
            status: { $in: ["pending", "active"] },
        })
            .sort({ createdAt: -1 })
            .exec();
        if (!campaign) throw new NotFoundError("You have no open sponsorship campaign.");
        if (campaign.paymentStatus !== "unpaid") {
            throw new ConflictError("This campaign has already been paid for.");
        }
        if (campaign.amountMinor === 0) {
            const amountMinor = await this.price(new Date());
            if (amountMinor < 1) {
                throw new PreconditionFailedError(
                    "The sponsorship price must be at least 1 minor unit.",
                );
            }
            await CampaignModel.updateOne(
                { _id: campaign._id, amountMinor: 0 },
                { $set: { amountMinor } },
            ).exec();
            campaign.amountMinor = amountMinor;
        }
        return this.payments.startSubjectPayment({
            kind: "sponsorship_sandbox",
            subjectKey: `sponsorship:${campaign._id.toString()}`,
            payerId: agencyId,
            agencyId,
            projectId: null,
            milestoneId: null,
            campaignId: campaign._id,
            amountMinor: campaign.amountMinor,
            orderPrefix: "SWSPN",
            provider: context.provider,
            ip: context.ip,
        });
    }

    /** Applies a verified sponsorship payment to the campaign it paid for. Idempotent through the intent id. */
    public async applyVerified(intentId: string, session?: ClientSession): Promise<void> {
        const run = async (s: ClientSession) => {
            const intent = await PaymentIntentModel.findById(intentId).session(s).exec();
            if (
                intent?.kind !== "sponsorship_sandbox" ||
                intent.status !== "verified" ||
                !intent.campaignId
            ) {
                return;
            }
            const campaign = await CampaignModel.findOneAndUpdate(
                { _id: intent.campaignId, paymentStatus: "unpaid" },
                {
                    $set: {
                        paymentStatus: "paid",
                        paymentIntentId: intent._id,
                        paidAt: intent.verifiedAt ?? new Date(),
                        paymentSandbox: intent.environment !== "live",
                    },
                },
                { session: s, returnDocument: "after" },
            ).exec();
            if (!campaign) return;
            await this.audit.record(
                {
                    event: "money.sponsorship_payment_verified",
                    targetType: "campaign",
                    targetId: campaign._id,
                    metadata: {
                        amountMinor: campaign.amountMinor,
                        environment: intent.environment,
                        simulation: demo_simulated_label,
                    },
                },
                { session: s },
            );
            await queueNotice(
                {
                    userId: intent.agencyId.toString(),
                    kind: "money.sponsorship_paid",
                    title: "Your sponsorship payment was recorded",
                    subtitle: "This is a DEMO sandbox payment. No real money was charged.",
                    key: `campaign:${campaign._id.toString()}:paid`,
                },
                s,
            );
        };
        if (session) return run(session);
        await withTransaction(run);
    }

    /** Staff list of campaigns with their payment state, newest first. */
    public async staffList(limit = 100) {
        const rows = await CampaignModel.find()
            .sort({ createdAt: -1, _id: -1 })
            .limit(limit)
            .lean()
            .exec();
        return rows.map((row) => ({
            id: row._id.toString(),
            agencyId: row.agencyId.toString(),
            status: row.status,
            paymentStatus: row.paymentStatus,
            amountMinor: row.amountMinor,
            paidAt: row.paidAt?.toISOString() ?? null,
            sandbox: row.paymentSandbox,
            simulation: demo_simulated_label,
        }));
    }
}

export const sponsorshipBillingService = new SponsorshipBillingService();
