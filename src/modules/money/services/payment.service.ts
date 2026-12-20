import { randomBytes } from "node:crypto";
import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import {
    BadRequestError,
    ConflictError,
    NotFoundError,
    PreconditionFailedError,
    ServiceUnavailableError,
} from "@shared/errors/app.error.js";
import { logger } from "@utils/logger.js";
import type { AgreementService } from "@modules/delivery/services/agreement.service.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import {
    PaymentIntentModel,
    type PaymentIntentDoc,
} from "@modules/money/models/payment-intent.model.js";
import {
    PaymentProviderMalformedResponseError,
    PaymentProviderMismatchError,
    PaymentProviderUnavailableError,
    type PaymentProvider,
    type PaymentProviderId,
} from "@modules/money/services/payment-provider.js";
import { activePaymentProvider } from "@modules/money/services/payment-provider-registry.js";
import type { PaymentView, ProjectPaymentsView } from "@modules/money/payment.schemas.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { agreementService as defaultAgreementService } from "@modules/delivery/services/agreement.service.js";

const oid = (value: string, what: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new NotFoundError(`${what} does not exist.`);
    return new Types.ObjectId(value);
};

const providerId: PaymentProviderId = "shurjopay";
const environment = "sandbox" as const;

const toView = (row: PaymentIntentDoc, includeCheckoutUrl: boolean): PaymentView => ({
    id: row._id.toString(),
    projectId: row.projectId.toString(),
    milestoneId: row.milestoneId.toString(),
    provider: providerId,
    environment,
    orderId: row.orderId,
    providerOrderId: row.providerOrderId,
    amountMinor: row.amountMinor,
    currency: row.currency,
    status: row.status,
    sandbox: true,
    realMoneyReceived: false,
    checkoutUrl: includeCheckoutUrl && row.status === "pending" ? (row.checkoutUrl ?? null) : null,
    bankTransactionId: row.bankTransactionId,
    paymentMethod: row.paymentMethod,
    providerCode: row.providerCode,
    failureReason: row.failureReason,
    createdAt: row.createdAt.toISOString(),
    initiatedAt: row.initiatedAt?.toISOString() ?? null,
    verifiedAt: row.verifiedAt?.toISOString() ?? null,
    failedAt: row.failedAt?.toISOString() ?? null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
});

const safeReason = (error: unknown): string => {
    if (error instanceof PaymentProviderMalformedResponseError) {
        return `malformed_${error.reason}`.slice(0, 80);
    }
    if (error instanceof PaymentProviderMismatchError)
        return `mismatch_${error.reason}`.slice(0, 80);
    if (error instanceof PaymentProviderUnavailableError) return error.reason.slice(0, 80);
    return "provider_error";
};

/**
 * Sandbox milestone payment flow (ShurjoPay local testing only).
 *
 * The external SDK call is never made inside a MongoDB transaction: the durable intent is committed first,
 * the provider is called outside, and its answer is applied by a guarded update. Verification is always
 * server-side and validates provider reference, merchant order id, amount, currency and the associated
 * milestone/project record before changing state.
 *
 * A verified sandbox payment is deliberately NOT written to `money_funds` or the ledger and never changes
 * the milestone's `fundId`: sandbox money is not real, so it must not create a paid entitlement, a held
 * balance, an invoice or a release path. `realMoneyReceived` stays false and `sandbox` stays true.
 */
export class PaymentService {
    constructor(
        private readonly providerOverride?: PaymentProvider,
        private readonly audit: AuditService = auditService,
        private readonly agreements: AgreementService = defaultAgreementService,
    ) {}

    private get provider(): PaymentProvider {
        return this.providerOverride ?? activePaymentProvider();
    }

    private providerSummary(): ProjectPaymentsView["provider"] {
        const provider = this.provider;
        return {
            id: provider.id,
            environment: provider.environment,
            configured: provider.isConfigured(),
        };
    }

    public async forProject(userId: string, projectId: string): Promise<ProjectPaymentsView> {
        const project = await ProjectModel.findById(oid(projectId, "Project")).lean().exec();
        const isClient = project?.clientId.toString() === userId;
        const isAgency = project?.agencyId?.toString() === userId;
        if (!project || (!isClient && !isAgency)) {
            throw new NotFoundError("That project does not exist.");
        }
        const rows = await PaymentIntentModel.find({ projectId: project._id })
            .sort({ createdAt: -1, _id: -1 })
            .limit(50)
            .lean()
            .exec();
        return {
            provider: this.providerSummary(),
            agreementLocked: await this.agreements.isLocked(project._id.toString()),
            payments: rows.map((row) => toView(row as unknown as PaymentIntentDoc, isClient)),
        };
    }

    private async eligibility(clientId: string, milestoneId: string, session?: ClientSession) {
        const milestone = await MilestoneModel.findById(oid(milestoneId, "Milestone"))
            .session(session ?? null)
            .exec();
        if (!milestone) throw new NotFoundError("That milestone does not exist.");
        const project = await ProjectModel.findOne({
            _id: milestone.projectId,
            clientId: oid(clientId, "User"),
        })
            .session(session ?? null)
            .exec();
        if (!project) throw new NotFoundError("That milestone does not exist.");
        const agencyId = project.agencyId;
        if (!agencyId) {
            throw new PreconditionFailedError("Hire an agency before paying a milestone.");
        }
        if (project.status !== "published") {
            throw new ConflictError("This project is not open for payment.");
        }
        if (project.planStatus !== "accepted") {
            throw new PreconditionFailedError(
                "The milestone plan must be accepted before payment.",
            );
        }
        if (milestone.disputed) throw new ConflictError("A disputed milestone cannot be paid.");
        if (milestone.fundId) throw new ConflictError("This milestone is already funded.");
        const hasFund = await FundModel.exists({ milestoneId: milestone._id }).session(
            session ?? null,
        );
        if (hasFund) throw new ConflictError("This milestone is already funded.");
        if (milestone.state === "planned") {
            throw new PreconditionFailedError("This milestone has not started yet.");
        }
        if (milestone.state !== "in_progress") {
            throw new ConflictError("This milestone is not awaiting funding.");
        }
        if (!(await this.agreements.isLocked(project._id.toString(), session))) {
            throw new PreconditionFailedError(
                "The agreement must be locked by both parties before payment.",
            );
        }
        return { project, milestone, agencyId };
    }

    private async recordVerificationFailure(
        actorId: string,
        intent: PaymentIntentDoc,
        reason: string,
    ): Promise<void> {
        try {
            await this.audit.record({
                event: "money.payment_verification_failed",
                actorId,
                targetType: "payment_intent",
                targetId: intent._id,
                metadata: { provider: providerId, environment, reason: reason.slice(0, 80) },
            });
        } catch {
            // Audit failure must not convert a rejected provider response into a 500.
        }
    }

    public async initiateSandboxPayment(
        clientId: string,
        milestoneId: string,
        context: { readonly ip: string },
    ): Promise<PaymentView> {
        const provider = this.provider;
        if (!provider.isConfigured()) {
            throw new ServiceUnavailableError("ShurjoPay sandbox is not configured.");
        }
        const user = await UserModel.findById(oid(clientId, "User"))
            .select({ name: 1, email: 1, phone: 1 })
            .lean()
            .exec();
        if (!user) throw new NotFoundError("That user does not exist.");

        const started = await withTransaction(async (session) => {
            const { project, milestone, agencyId } = await this.eligibility(
                clientId,
                milestoneId,
                session,
            );
            const existing = await PaymentIntentModel.find({ milestoneId: milestone._id })
                .sort({ createdAt: -1, _id: -1 })
                .session(session)
                .lean()
                .exec();
            if (existing.some((row) => row.status === "verified")) {
                throw new ConflictError(
                    "A sandbox payment for this milestone is already verified.",
                );
            }
            const active = existing.find(
                (row) => row.status === "pending" || row.status === "initializing",
            );
            if (active) {
                if (active.status === "pending" && active.checkoutUrl) {
                    return {
                        kind: "reused" as const,
                        intent: active as unknown as PaymentIntentDoc,
                    };
                }
                throw new ConflictError(
                    "A payment request for this milestone is already being started. Try again in a moment.",
                );
            }
            const now = new Date();
            const orderId = `SW${randomBytes(8).toString("hex")}`;
            const [created] = await PaymentIntentModel.create(
                [
                    {
                        kind: "milestone_funding_sandbox" as const,
                        provider: "shurjopay" as const,
                        environment: "sandbox" as const,
                        orderId,
                        providerOrderId: null,
                        checkoutUrl: null,
                        milestoneId: milestone._id,
                        projectId: project._id,
                        clientId: project.clientId,
                        agencyId,
                        amountMinor: milestone.amountMinor,
                        currency: "BDT",
                        status: "initializing",
                        createdAt: now,
                        updatedAt: now,
                    },
                ],
                { session },
            );
            if (!created) throw new Error("The payment intent could not be created.");
            await this.audit.record(
                {
                    event: "money.payment_requested",
                    actorId: clientId,
                    targetType: "payment_intent",
                    targetId: created._id,
                    metadata: {
                        amountMinor: created.amountMinor,
                        provider: providerId,
                        environment,
                    },
                },
                { session },
            );
            return {
                kind: "created" as const,
                intent: created.toObject() as unknown as PaymentIntentDoc,
            };
        });

        if (started.kind === "reused") return toView(started.intent, true);

        const intent = started.intent;
        try {
            const initiated = await provider.initiatePayment({
                orderId: intent.orderId,
                amountMinor: intent.amountMinor,
                currency: "BDT",
                customer: {
                    name: user.name,
                    email: user.email,
                    phone: user.phone?.trim() ? user.phone.trim() : "01700000000",
                    address: "ScopeWise sandbox test",
                    city: "Dhaka",
                    postCode: "1000",
                },
                clientIp: context.ip !== "" ? context.ip : "127.0.0.1",
            });

            const updated = await withTransaction(async (session) => {
                const doc = await PaymentIntentModel.findOneAndUpdate(
                    { _id: intent._id, status: "initializing" },
                    {
                        $set: {
                            status: "pending",
                            providerOrderId: initiated.providerOrderId,
                            checkoutUrl: initiated.checkoutUrl,
                            initiatedAt: new Date(),
                            failureReason: null,
                        },
                    },
                    { session, returnDocument: "after" },
                ).exec();
                if (!doc) {
                    const fresh = await PaymentIntentModel.findById(intent._id)
                        .session(session)
                        .exec();
                    if (
                        fresh?.status === "pending" &&
                        fresh.providerOrderId === initiated.providerOrderId
                    ) {
                        return fresh.toObject();
                    }
                    throw new ConflictError("The payment request could not be started. Try again.");
                }
                await this.audit.record(
                    {
                        event: "money.payment_initiated",
                        actorId: clientId,
                        targetType: "payment_intent",
                        targetId: doc._id,
                        metadata: {
                            amountMinor: doc.amountMinor,
                            provider: providerId,
                            environment,
                        },
                    },
                    { session },
                );
                return doc.toObject();
            });
            return toView(updated, true);
        } catch (error) {
            const known =
                error instanceof PaymentProviderUnavailableError ||
                error instanceof PaymentProviderMalformedResponseError ||
                error instanceof PaymentProviderMismatchError;
            if (!known) throw error;
            const reason = safeReason(error);
            await withTransaction(async (session) => {
                const doc = await PaymentIntentModel.findOneAndUpdate(
                    { _id: intent._id, status: "initializing" },
                    { $set: { status: "failed", failureReason: reason, failedAt: new Date() } },
                    { session, returnDocument: "after" },
                ).exec();
                if (doc) {
                    await this.audit.record(
                        {
                            event: "money.payment_failed",
                            actorId: clientId,
                            targetType: "payment_intent",
                            targetId: doc._id,
                            metadata: { provider: providerId, environment, reason },
                        },
                        { session },
                    );
                }
            });
            logger.warn(
                { paymentId: intent._id.toString(), reason },
                "ShurjoPay sandbox payment initiation failed",
            );
            throw new ServiceUnavailableError(
                "The payment gateway is unavailable right now. Try again.",
            );
        }
    }

    public async verifySandboxPayment(
        clientId: string,
        providerOrderId: string,
    ): Promise<PaymentView> {
        const intent = await PaymentIntentModel.findOne({ providerOrderId }).lean().exec();
        if (intent?.clientId.toString() !== clientId) {
            throw new NotFoundError("That payment does not exist.");
        }
        const row = intent;
        if (row.status === "verified" || row.status === "failed" || row.status === "cancelled") {
            return toView(row, true);
        }
        if (row.status !== "pending" || !row.providerOrderId) {
            throw new ConflictError("This payment is not ready to verify.");
        }
        const provider = this.provider;
        if (!provider.isConfigured()) {
            throw new ServiceUnavailableError("ShurjoPay sandbox is not configured.");
        }

        const project = await ProjectModel.findById(row.projectId).lean().exec();
        const milestone = await MilestoneModel.findById(row.milestoneId).lean().exec();
        if (
            !project ||
            !milestone ||
            project.clientId.toString() !== clientId ||
            project.agencyId?.toString() !== row.agencyId.toString() ||
            milestone.projectId.toString() !== row.projectId.toString() ||
            milestone.amountMinor !== row.amountMinor
        ) {
            await this.recordVerificationFailure(clientId, row, "business_record_mismatch");
            throw new ConflictError(
                "This payment no longer matches the project. Start a new payment request.",
            );
        }

        let result;
        try {
            result = await provider.verifyPayment({
                providerOrderId: row.providerOrderId,
                orderId: row.orderId,
                amountMinor: row.amountMinor,
                currency: "BDT",
            });
        } catch (error) {
            if (error instanceof PaymentProviderMismatchError) {
                await this.recordVerificationFailure(clientId, row, error.reason);
                throw new BadRequestError("The payment details did not match this request.");
            }
            if (error instanceof PaymentProviderMalformedResponseError) {
                await this.recordVerificationFailure(clientId, row, `malformed_${error.reason}`);
                throw new ServiceUnavailableError(
                    "The payment could not be verified right now. Try again.",
                );
            }
            if (error instanceof PaymentProviderUnavailableError) {
                logger.warn(
                    { paymentId: row._id.toString(), reason: error.reason },
                    "ShurjoPay sandbox verification unavailable",
                );
                throw new ServiceUnavailableError(
                    "The payment gateway is unavailable right now. Try again.",
                );
            }
            throw error;
        }

        if (result.status === "pending") {
            await PaymentIntentModel.updateOne(
                { _id: row._id, status: "pending" },
                { $set: { providerCode: result.providerCode } },
            ).exec();
            return toView(
                {
                    ...row,
                    providerCode: result.providerCode,
                },
                true,
            );
        }

        if (result.status === "failed" || result.status === "cancelled") {
            const updated = await withTransaction(async (session) => {
                const doc = await PaymentIntentModel.findOneAndUpdate(
                    { _id: row._id, status: "pending" },
                    {
                        $set: {
                            status: result.status,
                            providerCode: result.providerCode,
                            failureReason:
                                result.status === "failed"
                                    ? "provider_failed"
                                    : "provider_cancelled",
                            ...(result.status === "failed"
                                ? { failedAt: new Date() }
                                : { cancelledAt: new Date() }),
                        },
                    },
                    { session, returnDocument: "after" },
                ).exec();
                if (!doc) {
                    const fresh = await PaymentIntentModel.findById(row._id)
                        .session(session)
                        .exec();
                    if (fresh?.status === result.status) {
                        return fresh.toObject();
                    }
                    throw new ConflictError("That payment changed. Refresh and try again.");
                }
                await this.audit.record(
                    {
                        event:
                            result.status === "failed"
                                ? "money.payment_failed"
                                : "money.payment_cancelled",
                        actorId: clientId,
                        targetType: "payment_intent",
                        targetId: doc._id,
                        metadata: {
                            provider: providerId,
                            environment,
                            ...(result.status === "failed" && { reason: "provider_failed" }),
                        },
                    },
                    { session },
                );
                return doc.toObject();
            });
            return toView(updated, true);
        }

        try {
            const updated = await withTransaction(async (session) => {
                const doc = await PaymentIntentModel.findOneAndUpdate(
                    { _id: row._id, status: "pending" },
                    {
                        $set: {
                            status: "verified",
                            verifiedKey: `milestone:${row.milestoneId.toString()}:sandbox`,
                            providerOrderId: result.providerOrderId,
                            providerCode: result.providerCode,
                            bankTransactionId: result.bankTransactionId,
                            paymentMethod: result.paymentMethod,
                            verifiedAt: new Date(),
                            failureReason: null,
                        },
                    },
                    { session, returnDocument: "after" },
                ).exec();
                if (!doc) {
                    const fresh = await PaymentIntentModel.findById(row._id)
                        .session(session)
                        .exec();
                    if (fresh?.status === "verified") {
                        return fresh.toObject();
                    }
                    throw new ConflictError("That payment changed. Refresh and try again.");
                }
                await this.audit.record(
                    {
                        event: "money.payment_verified",
                        actorId: clientId,
                        targetType: "payment_intent",
                        targetId: doc._id,
                        metadata: {
                            amountMinor: doc.amountMinor,
                            provider: providerId,
                            environment,
                            ...(doc.providerOrderId && {
                                providerOrderId: doc.providerOrderId,
                            }),
                        },
                    },
                    { session },
                );
                return doc.toObject();
            });
            return toView(updated, true);
        } catch (error) {
            if ((error as { code?: number }).code === 11000) {
                throw new ConflictError(
                    "A sandbox payment for this milestone is already verified.",
                );
            }
            throw error;
        }
    }
}

export const paymentService = new PaymentService();
