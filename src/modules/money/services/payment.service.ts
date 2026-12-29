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
import {
    paymentSettlementService,
    type PaymentSettlementService,
} from "@modules/money/services/payment-settlement.service.js";
import type { AgreementService } from "@modules/delivery/services/agreement.service.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { agreementService as defaultAgreementService } from "@modules/delivery/services/agreement.service.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import {
    PaymentIntentModel,
    type PaymentIntentDoc,
} from "@modules/money/models/payment-intent.model.js";
import {
    PaymentProviderError,
    type PaymentProvider,
    type PaymentProviderMetadata,
} from "@modules/money/services/payment-provider.js";
import {
    PaymentProviderRegistry,
    activePaymentProviderRegistry,
} from "@modules/money/services/payment-provider-registry.js";
import type { PaymentView, ProjectPaymentsView } from "@modules/money/payment.schemas.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";

const oid = (value: string, what: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new NotFoundError(`${what} does not exist.`);
    return new Types.ObjectId(value);
};

const toView = (row: PaymentIntentDoc, includeCheckoutUrl: boolean): PaymentView => ({
    id: row._id.toString(),
    projectId: row.projectId.toString(),
    milestoneId: row.milestoneId.toString(),
    provider: row.provider,
    environment: row.environment,
    orderId: row.orderId,
    providerOrderId: row.providerOrderId,
    amountMinor: row.amountMinor,
    currency: row.currency,
    status: row.status,
    sandbox: true,
    realMoneyReceived: false,
    checkoutUrl: includeCheckoutUrl && row.status === "pending" ? (row.checkoutUrl ?? null) : null,
    providerTransactionId: row.providerTransactionId ?? row.bankTransactionId ?? null,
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
    if (error instanceof PaymentProviderError) return error.reason.slice(0, 80);
    return "provider_error";
};

/** Keeps provider-specific extra metadata isolated, bounded and free of nested/raw provider payloads. */
export const sanitizeProviderMetadata = (value: unknown): PaymentProviderMetadata | null => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const out: Record<string, string | number | boolean | null> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 20)) {
        if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key)) continue;
        if (
            entry === null ||
            typeof entry === "boolean" ||
            (typeof entry === "number" && Number.isFinite(entry))
        ) {
            out[key] = entry;
        } else if (typeof entry === "string") {
            out[key] = entry.slice(0, 200);
        }
    }
    return Object.keys(out).length > 0 ? out : null;
};

/**
 * Provider-neutral milestone payment flow.
 *
 * The active provider registry selects adapters from configuration; this service never references a
 * provider SDK or a provider-specific status string. The external call is never made inside a MongoDB
 * transaction: the durable intent is committed first, the provider is called outside, and its normalized
 * answer is applied by a guarded update. Verification resolves the provider persisted on the intent and
 * validates provider reference, merchant order id, amount, currency and the associated project/milestone.
 *
 * A verified sandbox payment is deliberately NOT written to `money_funds` or the ledger and never changes
 * the milestone's `fundId`: sandbox money is not real, so it must not create a paid entitlement, held
 * balance, invoice or release path. Live money movement remains gated on the approved provider/legal decision.
 */
export class PaymentService {
    private readonly overrideRegistry?: PaymentProviderRegistry;

    constructor(
        providerOverride?: PaymentProvider,
        private readonly audit: AuditService = auditService,
        private readonly agreements: AgreementService = defaultAgreementService,
        private readonly settlement: PaymentSettlementService = paymentSettlementService,
    ) {
        if (providerOverride) {
            this.overrideRegistry = new PaymentProviderRegistry([providerOverride], {
                enabledIds: [providerOverride.id],
                defaultId: providerOverride.id,
            });
        }
    }

    private get registry(): PaymentProviderRegistry {
        return this.overrideRegistry ?? activePaymentProviderRegistry();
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
        const summaries = this.registry.summaries();
        return {
            providers: summaries.map((summary) => ({
                ...summary,
                capabilities: {
                    ...summary.capabilities,
                    currencies: [...summary.capabilities.currencies],
                },
            })),
            defaultProviderId: summaries.find((provider) => provider.isDefault)?.id ?? null,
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

    private providerUnavailable(reason: string): never {
        if (reason === "unknown_provider" || reason === "disabled_provider") {
            throw new BadRequestError("That payment provider is not available.");
        }
        // D-M14-01 is approved conditionally: a live-environment adapter is never usable until the partner
        // is named and the legal clearance and partner contract exist. Nothing here can create live money.
        if (reason === "live_not_authorized") {
            throw new ServiceUnavailableError("Live payments are not enabled.");
        }
        if (reason === "ambiguous_default") {
            throw new ServiceUnavailableError("No default payment provider is configured.");
        }
        throw new ServiceUnavailableError("No payment provider is configured.");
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
                metadata: {
                    provider: intent.provider,
                    environment: intent.environment,
                    reason: reason.slice(0, 80),
                },
            });
        } catch {
            // Audit failure must not convert a rejected provider response into a 500.
        }
    }

    private resolveForRequest(requestedProvider: string | undefined): PaymentProvider {
        const resolution = this.registry.resolveForInitiation(requestedProvider);
        if (!resolution.ok) this.providerUnavailable(resolution.reason);
        if (!resolution.provider.capabilities.initiation) {
            throw new ServiceUnavailableError("That payment provider cannot start payments.");
        }
        return resolution.provider;
    }

    public async initiatePayment(
        clientId: string,
        milestoneId: string,
        context: { readonly ip: string; readonly provider?: string | undefined },
    ): Promise<PaymentView> {
        const provider = this.resolveForRequest(context.provider);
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
                        kind: "milestone_funding_sandbox",
                        provider: provider.id,
                        environment: provider.environment,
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
                        providerMetadata: null,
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
                        provider: provider.id,
                        environment: provider.environment,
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
                            providerMetadata: sanitizeProviderMetadata(initiated.metadata),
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
                            provider: intent.provider,
                            environment: intent.environment,
                        },
                    },
                    { session },
                );
                return doc.toObject();
            });
            return toView(updated, true);
        } catch (error) {
            if (!(error instanceof PaymentProviderError)) throw error;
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
                            metadata: {
                                provider: intent.provider,
                                environment: intent.environment,
                                reason,
                            },
                        },
                        { session },
                    );
                }
            });
            logger.warn(
                { paymentId: intent._id.toString(), provider: intent.provider, reason },
                "payment initiation failed",
            );
            throw new ServiceUnavailableError(
                "The payment gateway is unavailable right now. Try again.",
            );
        }
    }

    public async verifyPayment(
        clientId: string,
        providerOrderId: string,
        requestedProvider?: string,
    ): Promise<PaymentView> {
        const intent = await PaymentIntentModel.findOne({ providerOrderId }).lean().exec();
        if (intent?.clientId.toString() !== clientId) {
            throw new NotFoundError("That payment does not exist.");
        }
        if (requestedProvider !== undefined && intent.provider !== requestedProvider) {
            throw new NotFoundError("That payment does not exist.");
        }
        const row = intent;
        if (row.status === "verified" || row.status === "failed" || row.status === "cancelled") {
            return toView(row, true);
        }
        if (row.status !== "pending" || !row.providerOrderId) {
            throw new ConflictError("This payment is not ready to verify.");
        }
        const provider = this.registry.resolveForIntent(row.provider, row.environment);
        if (!provider?.capabilities.verification) {
            throw new ServiceUnavailableError("That payment provider is not available.");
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
            if (!(error instanceof PaymentProviderError)) throw error;
            await this.recordVerificationFailure(clientId, row, error.reason);
            if (error.kind === "mismatch") {
                throw new BadRequestError("The payment details did not match this request.");
            }
            if (error.kind === "malformed_response") {
                throw new ServiceUnavailableError(
                    "The payment could not be verified right now. Try again.",
                );
            }
            logger.warn(
                {
                    paymentId: row._id.toString(),
                    provider: row.provider,
                    reason: error.reason,
                },
                "payment verification unavailable",
            );
            throw new ServiceUnavailableError(
                "The payment gateway is unavailable right now. Try again.",
            );
        }

        const providerMetadata = sanitizeProviderMetadata(result.metadata);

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
                            providerTransactionId: result.providerTransactionId,
                            paymentMethod: result.paymentMethod,
                            providerMetadata,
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
                            provider: row.provider,
                            environment: row.environment,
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
                            verifiedKey: `milestone:${row.milestoneId.toString()}:${row.environment}`,
                            providerOrderId: result.providerOrderId,
                            providerCode: result.providerCode,
                            providerTransactionId: result.providerTransactionId,
                            paymentMethod: result.paymentMethod,
                            providerMetadata,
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
                            provider: row.provider,
                            environment: row.environment,
                            ...(doc.providerOrderId && {
                                providerOrderId: doc.providerOrderId,
                            }),
                        },
                    },
                    { session },
                );
                return doc.toObject();
            });
            // Payment → money bridge (D-M14-01): a sandbox intent never settles; a live intent settles only
            // when the live gate is satisfied for that provider. A failure here never turns a verified
            // payment into an error response, and the bridge is idempotent through its partner reference.
            try {
                await this.settlement.settleVerified(updated);
            } catch (error) {
                logger.error(
                    { err: error, intent: updated._id.toString() },
                    "payment settlement bridge failed",
                );
            }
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
