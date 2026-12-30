import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { userSessionService } from "@modules/user-auth/services/user-session.service.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { AgreementModel } from "@modules/delivery/models/agreement.model.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { InvoiceModel } from "@modules/money/models/invoice.model.js";
import { InvoiceSequenceModel } from "@modules/money/models/invoice-sequence.model.js";
import { PaymentIntentModel } from "@modules/money/models/payment-intent.model.js";
import {
    PaymentProviderMismatchError,
    PaymentProviderUnavailableError,
    type PaymentInitiationRequest,
    type PaymentInitiationResult,
    type PaymentProvider,
    type PaymentVerificationRequest,
    type PaymentVerificationResult,
} from "@modules/money/services/payment-provider.js";
import { setPaymentProviderForTests } from "@modules/money/services/payment-provider-registry.js";
import { connectIsolatedDb } from "./helpers.js";

const prefix = "/api/v1/auth";
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";

let app: Express;
let cleanup: () => Promise<void>;
let seq = 0;

type FakeState = {
    configured: boolean;
    initiateCalls: PaymentInitiationRequest[];
    verifyCalls: PaymentVerificationRequest[];
    initiateError: Error | null;
    verifyError: Error | null;
    initiateResult: (input: PaymentInitiationRequest) => PaymentInitiationResult;
    verifyResult: (input: PaymentVerificationRequest) => PaymentVerificationResult;
};

const fakeState: FakeState = {
    configured: true,
    initiateCalls: [],
    verifyCalls: [],
    initiateError: null,
    verifyError: null,
    initiateResult: () => ({
        providerOrderId: `NOKTEST${++seq}`,
        checkoutUrl: "https://securepay.shurjopayment.com/spaycheckout/?token=test",
    }),
    verifyResult: (input) => ({
        status: "verified",
        providerOrderId: input.providerOrderId,
        orderId: input.orderId,
        amountMinor: input.amountMinor,
        currency: "BDT",
        providerCode: "1000",
        providerTransactionId: "BANK-SANDBOX-1",
        paymentMethod: "bkash",
    }),
};

const fakeProvider: PaymentProvider = {
    id: "shurjopay",
    displayName: "Fake Sandbox",
    environment: "sandbox",
    capabilities: {
        initiation: true,
        verification: true,
        cancellation: false,
        webhooks: false,
        currencies: ["BDT"],
        sandboxOnly: true,
    },
    isConfigured: () => fakeState.configured,
    initiatePayment: async (input) => {
        fakeState.initiateCalls.push(input);
        if (fakeState.initiateError) throw fakeState.initiateError;
        return fakeState.initiateResult(input);
    },
    verifyPayment: async (input) => {
        fakeState.verifyCalls.push(input);
        if (fakeState.verifyError) throw fakeState.verifyError;
        return fakeState.verifyResult(input);
    },
};

beforeAll(async () => {
    cleanup = await connectIsolatedDb("shurjopay-payment");
    await Promise.all([
        AuditEventModel.init(),
        OutboxModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        AgencyProfileModel.init(),
        ProjectModel.init(),
        MilestoneModel.init(),
        AgreementModel.init(),
        FundModel.init(),
        LedgerEntryModel.init(),
        InvoiceModel.init(),
        InvoiceSequenceModel.init(),
        PaymentIntentModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
    setPaymentProviderForTests(fakeProvider);
});

afterEach(() => {
    fakeState.configured = true;
    fakeState.initiateCalls = [];
    fakeState.verifyCalls = [];
    fakeState.initiateError = null;
    fakeState.verifyError = null;
    fakeState.initiateResult = () => ({
        providerOrderId: `NOKTEST${++seq}`,
        checkoutUrl: "https://securepay.shurjopayment.com/spaycheckout/?token=test",
    });
    fakeState.verifyResult = (input) => ({
        status: "verified",
        providerOrderId: input.providerOrderId,
        orderId: input.orderId,
        amountMinor: input.amountMinor,
        currency: "BDT",
        providerCode: "1000",
        providerTransactionId: "BANK-SANDBOX-1",
        paymentMethod: "bkash",
    });
});

afterAll(async () => {
    setPaymentProviderForTests(null);
    await cleanup();
});

const bff = () => ({
    "x-user-bff-key": user_bff,
    "x-user-client-ip": "127.0.0.1",
});

const headers = (token?: string) => ({
    ...bff(),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
});

const person = async (role: "client" | "agency", name: string) => {
    const user = await UserModel.create({
        email: `sp${++seq}@example.com`,
        name,
        status: "active",
        termsVersion: "sandbox-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    const session = await userSessionService.create(user, true);
    return { id: user._id.toString(), user, session: session.token };
};

const scenario = async (
    options: {
        locked?: boolean;
        state?: "in_progress" | "planned";
        funded?: boolean;
        planStatus?: "accepted" | "proposed";
        amountMinor?: number;
    } = {},
) => {
    const client = await person("client", "Sandbox Client");
    const agency = await person("agency", "Sandbox Agency");
    const amountMinor = options.amountMinor ?? 125_050;
    const project = await ProjectModel.create({
        clientId: client.user._id,
        agencyId: agency.user._id,
        title: "Sandbox payment project",
        budgetMinor: amountMinor,
        status: "published",
        planStatus: options.planStatus ?? "accepted",
    });
    let fundId: Types.ObjectId | null = null;
    if (options.funded) {
        const fund = await FundModel.create({
            milestoneId: new Types.ObjectId(),
            projectId: project._id,
            clientId: client.user._id,
            agencyId: agency.user._id,
            amountMinor,
            via: "bKash",
            partnerRef: `REF-${++seq}`,
        });
        fundId = fund._id;
    }
    const milestone = await MilestoneModel.create({
        projectId: project._id,
        number: 1,
        scope: "Sandbox milestone",
        amountMinor,
        state: options.state ?? "in_progress",
        fundId: fundId?.toString() ?? null,
        fundedAt: options.funded ? new Date() : null,
    });
    await AgreementModel.create({
        projectId: project._id,
        version: 1,
        scopeVersion: 1,
        text: "Sandbox agreement",
        checksum: "sandbox-checksum",
        ...(options.locked === false ? {} : { lockedAt: new Date(), lockedBy: "client" }),
    });
    return { client, agency, project, milestone };
};

const post = (token: string | undefined, path: string, body: object = {}) =>
    request(app).post(`${prefix}${path}`).set(headers(token)).send(body);
const get = (token: string | undefined, path: string) =>
    request(app).get(`${prefix}${path}`).set(headers(token));

const initiate = (token: string, milestoneId: string) =>
    post(token, `/market/milestones/${milestoneId}/payments`, {});
const verify = (token: string | undefined, providerOrderId: string) =>
    post(token, "/market/payments/shurjopay/verify", { providerOrderId });

describe("ShurjoPay sandbox milestone payment", () => {
    it("initiates a sandbox payment once, returns checkout URL and gets the same pending intent on duplicate", async () => {
        const { client, project, milestone } = await scenario();
        const first = await initiate(client.session, milestone.id);
        expect(first.status).toBe(200);
        expect(first.body.data).toMatchObject({
            status: "pending",
            sandbox: true,
            realMoneyReceived: false,
            amountMinor: milestone.amountMinor,
            currency: "BDT",
            provider: "shurjopay",
            environment: "sandbox",
        });
        expect(first.body.data.checkoutUrl).toContain("securepay.shurjopayment.com");
        expect(fakeState.initiateCalls).toHaveLength(1);
        expect(fakeState.initiateCalls[0]).toMatchObject({
            orderId: first.body.data.orderId,
            amountMinor: milestone.amountMinor,
            currency: "BDT",
            clientIp: "127.0.0.1",
            customer: { name: "Sandbox Client", email: expect.stringContaining("@example.com") },
        });

        const second = await initiate(client.session, milestone.id);
        expect(second.status).toBe(200);
        expect(second.body.data.id).toBe(first.body.data.id);
        expect(fakeState.initiateCalls).toHaveLength(1);

        const intent = await PaymentIntentModel.findById(first.body.data.id).exec();
        expect(intent?.providerOrderId).toMatch(/^NOKTEST/);
        expect(intent?.status).toBe("pending");
        expect(await FundModel.countDocuments({})).toBe(0);
        expect(await LedgerEntryModel.countDocuments({})).toBe(0);
        expect(await InvoiceModel.countDocuments({})).toBe(0);
        expect((await MilestoneModel.findById(milestone._id))?.fundId).toBeNull();
        const auditEvents = await AuditEventModel.find({ targetId: intent?._id }).lean().exec();
        expect(auditEvents.map((e) => e.event).sort()).toEqual([
            "money.payment_initiated",
            "money.payment_requested",
        ]);

        const agencyView = await get(
            (await person("agency", "Viewer Agency")).session,
            `/market/projects/${project.id}/payments`,
        );
        expect(agencyView.status).toBe(404); // not the project's agency
    });

    it("verifies a successful sandbox payment and handles repeated callbacks idempotently without moving real money", async () => {
        const { client, project, milestone } = await scenario();
        const started = await initiate(client.session, milestone.id);
        const providerOrderId = started.body.data.providerOrderId as string;
        const orderId = started.body.data.orderId as string;

        const verified = await verify(client.session, providerOrderId);
        expect(verified.status).toBe(200);
        expect(verified.body.data).toMatchObject({
            status: "verified",
            sandbox: true,
            realMoneyReceived: false,
            providerOrderId,
            orderId,
            providerTransactionId: "BANK-SANDBOX-1",
            paymentMethod: "bkash",
        });
        expect(fakeState.verifyCalls).toHaveLength(1);
        expect(fakeState.verifyCalls[0]).toMatchObject({
            providerOrderId,
            orderId,
            amountMinor: milestone.amountMinor,
            currency: "BDT",
        });
        expect(verified.body.data.checkoutUrl).toBeNull();

        const stored = await PaymentIntentModel.findOne({ providerOrderId }).lean().exec();
        expect(stored?.status).toBe("verified");
        expect(stored?.verifiedKey).toBe(`milestone:${milestone.id}:sandbox`);
        expect(stored?.verifiedAt).toBeInstanceOf(Date);
        expect(await FundModel.countDocuments({})).toBe(0);
        expect(await LedgerEntryModel.countDocuments({})).toBe(0);
        expect(await InvoiceModel.countDocuments({})).toBe(0);
        expect((await MilestoneModel.findById(milestone._id))?.fundId).toBeNull();

        const repeat = await verify(client.session, providerOrderId);
        expect(repeat.status).toBe(200);
        expect(repeat.body.data.status).toBe("verified");
        expect(fakeState.verifyCalls).toHaveLength(1);
        expect(await AuditEventModel.countDocuments({ event: "money.payment_verified" })).toBe(1);

        const projectPayments = await get(
            client.session,
            `/market/projects/${project.id}/payments`,
        );
        expect(projectPayments.status).toBe(200);
        expect(projectPayments.body.data).toMatchObject({
            providers: [
                {
                    id: "shurjopay",
                    displayName: "Fake Sandbox",
                    environment: "sandbox",
                    configured: true,
                    isDefault: true,
                },
            ],
            defaultProviderId: "shurjopay",
            agreementLocked: true,
        });
        expect(projectPayments.body.data.payments[0]).toMatchObject({
            id: started.body.data.id,
            status: "verified",
            sandbox: true,
            realMoneyReceived: false,
        });
    });

    it("handles pending, failed and cancelled statuses and allows a new attempt after failure/cancel", async () => {
        const { client, milestone } = await scenario();
        const first = await initiate(client.session, milestone.id);
        const firstRef = first.body.data.providerOrderId as string;

        fakeState.verifyResult = (input) => ({
            status: "pending",
            providerOrderId: input.providerOrderId,
            orderId: input.orderId,
            amountMinor: input.amountMinor,
            currency: "BDT",
            providerCode: "1068",
            providerTransactionId: null,
            paymentMethod: null,
        });
        const pending = await verify(client.session, firstRef);
        expect(pending.status).toBe(200);
        expect(pending.body.data.status).toBe("pending");
        // A "still pending" answer is a money state observation: it is audited like every other outcome.
        const pendingAudit = await AuditEventModel.findOne({
            event: "money.payment_verification_pending",
            targetId: pending.body.data.id,
        })
            .lean()
            .exec();
        expect(pendingAudit?.metadata).toMatchObject({ providerCode: "1068" });

        fakeState.verifyResult = (input) => ({
            status: "failed",
            providerOrderId: input.providerOrderId,
            orderId: input.orderId,
            amountMinor: input.amountMinor,
            currency: "BDT",
            providerCode: "1001",
            providerTransactionId: null,
            paymentMethod: null,
        });
        const failed = await verify(client.session, firstRef);
        expect(failed.status).toBe(200);
        expect(failed.body.data).toMatchObject({
            status: "failed",
            failureReason: "provider_failed",
        });
        const failedAgain = await verify(client.session, firstRef);
        expect(failedAgain.status).toBe(200);
        expect(failedAgain.body.data.status).toBe("failed");

        const second = await initiate(client.session, milestone.id);
        expect(second.status).toBe(200);
        expect(second.body.data.id).not.toBe(first.body.data.id);
        const secondRef = second.body.data.providerOrderId as string;

        fakeState.verifyResult = (input) => ({
            status: "cancelled",
            providerOrderId: input.providerOrderId,
            orderId: input.orderId,
            amountMinor: input.amountMinor,
            currency: "BDT",
            providerCode: "1002",
            providerTransactionId: null,
            paymentMethod: null,
        });
        const cancelled = await verify(client.session, secondRef);
        expect(cancelled.status).toBe(200);
        expect(cancelled.body.data.status).toBe("cancelled");
        expect(await FundModel.countDocuments({})).toBe(0);
        expect(await LedgerEntryModel.countDocuments({})).toBe(0);
    });

    it("rejects provider mismatches and unavailable responses without marking the payment verified", async () => {
        const { client, milestone } = await scenario();
        const started = await initiate(client.session, milestone.id);
        const ref = started.body.data.providerOrderId as string;

        fakeState.verifyError = new PaymentProviderMismatchError("amount_mismatch");
        const mismatch = await verify(client.session, ref);
        expect(mismatch.status).toBe(400);
        expect(mismatch.body.error.message).toBe("The payment details did not match this request.");
        expect(JSON.stringify(mismatch.body)).not.toMatch(/amount_mismatch|NOKTEST|test-only/i);
        expect((await PaymentIntentModel.findOne({ providerOrderId: ref }))?.status).toBe(
            "pending",
        );
        expect(
            await AuditEventModel.exists({
                event: "money.payment_verification_failed",
                targetId: started.body.data.id,
            }),
        ).toBeTruthy();

        fakeState.verifyError = new PaymentProviderUnavailableError("timeout");
        const unavailable = await verify(client.session, ref);
        expect(unavailable.status).toBe(503);
        expect(unavailable.body.error.code).toBe("SERVICE_UNAVAILABLE");
        expect(JSON.stringify(unavailable.body)).not.toMatch(/timeout|NOKTEST|provider/i);
        expect((await PaymentIntentModel.findOne({ providerOrderId: ref }))?.status).toBe(
            "pending",
        );

        fakeState.verifyError = null;
        fakeState.initiateError = new PaymentProviderUnavailableError("timeout");
        const { client: client2, milestone: milestone2 } = await scenario();
        const failedInitiation = await initiate(client2.session, milestone2.id);
        expect(failedInitiation.status).toBe(503);
        expect(await PaymentIntentModel.exists({ milestoneId: milestone2._id })).toBeTruthy();
        const failedIntent = await PaymentIntentModel.findOne({
            milestoneId: milestone2._id,
        })
            .lean()
            .exec();
        expect(failedIntent?.status).toBe("failed");
        expect(failedIntent?.failureReason).toBe("timeout");
        expect(failedIntent?.checkoutUrl).toBeNull();
    });

    it("rejects forged parameters, invalid references, cross-user access and direct initiation without auth", async () => {
        const { client, agency, project, milestone } = await scenario();
        const started = await initiate(client.session, milestone.id);
        const ref = started.body.data.providerOrderId as string;

        expect(
            (await post(undefined, `/market/milestones/${milestone.id}/payments`, {})).status,
        ).toBe(401);
        expect(
            (await post(agency.session, `/market/milestones/${milestone.id}/payments`, {})).status,
        ).toBe(403);
        expect((await verify(undefined, ref)).status).toBe(401);

        const other = await person("client", "Other Client");
        expect((await get(other.session, `/market/projects/${project.id}/payments`)).status).toBe(
            404,
        );
        expect((await verify(other.session, ref)).status).toBe(404);
        expect((await verify(client.session, "NOKUNKNOWN999999")).status).toBe(404);
        expect((await verify(client.session, "bad ref!")).status).toBe(400);

        const forgedBody = await post(client.session, "/market/payments/shurjopay/verify", {
            providerOrderId: ref,
            status: "verified",
            amountMinor: milestone.amountMinor,
        });
        expect(forgedBody.status).toBe(400);
        const beforeQuery = fakeState.verifyResult;
        fakeState.verifyResult = (input) => ({
            status: "pending",
            providerOrderId: input.providerOrderId,
            orderId: input.orderId,
            amountMinor: input.amountMinor,
            currency: "BDT",
            providerCode: "1068",
            providerTransactionId: null,
            paymentMethod: null,
        });
        const queryAttempt = await post(
            client.session,
            "/market/payments/shurjopay/verify?status=verified",
            { providerOrderId: ref },
        );
        expect(queryAttempt.status).toBe(200);
        expect(queryAttempt.body.data.status).toBe("pending");
        fakeState.verifyResult = beforeQuery;
        expect(fakeState.verifyCalls).toHaveLength(1);
    });

    it("enforces eligibility: locked agreement, current in-progress milestone, no existing fund and plan accepted", async () => {
        const unlocked = await scenario({ locked: false });
        expect((await initiate(unlocked.client.session, unlocked.milestone.id)).status).toBe(412);

        const planned = await scenario({ state: "planned" });
        expect((await initiate(planned.client.session, planned.milestone.id)).status).toBe(412);

        const proposed = await scenario({ planStatus: "proposed" });
        expect((await initiate(proposed.client.session, proposed.milestone.id)).status).toBe(412);

        const funded = await scenario({ funded: true });
        expect((await initiate(funded.client.session, funded.milestone.id)).status).toBe(409);

        const wrongClient = await scenario();
        const other = await person("client", "Another Client");
        expect((await initiate(other.session, wrongClient.milestone.id)).status).toBe(404);

        fakeState.configured = false;
        const fresh = await scenario();
        const notConfigured = await initiate(fresh.client.session, fresh.milestone.id);
        expect(notConfigured.status).toBe(503);
        expect(await PaymentIntentModel.exists({ milestoneId: fresh.milestone._id })).toBeFalsy();
        const view = await get(
            fresh.client.session,
            `/market/projects/${fresh.project.id}/payments`,
        );
        expect(view.body.data.providers).toEqual([]);
        expect(view.body.data.defaultProviderId).toBeNull();
    });

    it("rejects verification when the associated business record changed and audits the mismatch", async () => {
        const { client, milestone } = await scenario();
        const started = await initiate(client.session, milestone.id);
        const ref = started.body.data.providerOrderId as string;
        await MilestoneModel.updateOne(
            { _id: milestone._id },
            { $set: { amountMinor: milestone.amountMinor + 1 } },
        ).exec();
        const changed = await verify(client.session, ref);
        expect(changed.status).toBe(409);
        expect(fakeState.verifyCalls).toHaveLength(0);
        expect((await PaymentIntentModel.findOne({ providerOrderId: ref }))?.status).toBe(
            "pending",
        );
        expect(
            await AuditEventModel.exists({
                event: "money.payment_verification_failed",
                targetId: started.body.data.id,
                "metadata.reason": "business_record_mismatch",
            }),
        ).toBeTruthy();
    });
});
