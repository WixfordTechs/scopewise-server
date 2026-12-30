import type { Express } from "express";
import { Types, type ClientSession } from "mongoose";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { userSessionService } from "@modules/user-auth/services/user-session.service.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { CampaignModel } from "@modules/marketplace/models/sponsorship-campaign.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { verification_checks } from "@modules/profile/models/client-profile.model.js";
import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { FeeVersionModel } from "@modules/money/models/fee-version.model.js";
import { PaymentIntentModel } from "@modules/money/models/payment-intent.model.js";
import { SubscriptionModel } from "@modules/money/models/subscription.model.js";
import {
    PaymentProviderUnavailableError,
    type PaymentInitiationRequest,
    type PaymentInitiationResult,
    type PaymentProvider,
    type PaymentVerificationRequest,
    type PaymentVerificationResult,
} from "@modules/money/services/payment-provider.js";
import { setPaymentProviderForTests } from "@modules/money/services/payment-provider-registry.js";
import { feeService } from "@modules/money/services/fee.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { connectIsolatedDb } from "./helpers.js";

const prefix = "/api/v1/auth";
const user_bff = process.env.USER_BFF_SECRET ?? "";

let app: Express;
let cleanup: () => Promise<void>;
let seq = 0;

type FakeState = {
    verifyStatus: "verified" | "pending" | "failed" | "cancelled";
    verifyError: Error | null;
    initiateError: Error | null;
};

const fakeState: FakeState = {
    verifyStatus: "verified",
    verifyError: null,
    initiateError: null,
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
    isConfigured: () => true,
    initiatePayment: (input: PaymentInitiationRequest): Promise<PaymentInitiationResult> => {
        if (fakeState.initiateError) return Promise.reject(fakeState.initiateError);
        void input;
        return Promise.resolve({
            providerOrderId: `SUBPAY${++seq}`,
            checkoutUrl: "https://securepay.shurjopayment.com/spaycheckout/?token=fake-token",
        });
    },
    verifyPayment: (input: PaymentVerificationRequest): Promise<PaymentVerificationResult> => {
        if (fakeState.verifyError) return Promise.reject(fakeState.verifyError);
        if (fakeState.verifyStatus !== "verified") {
            return Promise.resolve({
                status: fakeState.verifyStatus,
                providerOrderId: input.providerOrderId,
                orderId: input.orderId,
                amountMinor: input.amountMinor,
                currency: "BDT",
                providerCode: "0100",
                providerTransactionId: null,
                paymentMethod: null,
            });
        }
        return Promise.resolve({
            status: "verified",
            providerOrderId: input.providerOrderId,
            orderId: input.orderId,
            amountMinor: input.amountMinor,
            currency: "BDT",
            providerCode: "1000",
            providerTransactionId: "BANK-SANDBOX-SUB",
            paymentMethod: "bkash",
        });
    },
};

beforeAll(async () => {
    cleanup = await connectIsolatedDb("subscription");
    await Promise.all([
        AuditEventModel.init(),
        OutboxModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        AgencyProfileModel.init(),

        CampaignModel.init(),
        VerificationApplicationModel.init(),
        LedgerEntryModel.init(),
        FeeVersionModel.init(),
        PaymentIntentModel.init(),
        SubscriptionModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
    setPaymentProviderForTests(fakeProvider);
});

afterEach(() => {
    fakeState.verifyStatus = "verified";
    fakeState.verifyError = null;
    fakeState.initiateError = null;
});

afterAll(async () => {
    setPaymentProviderForTests(null);
    await cleanup();
});

const userHeaders = (bearer?: string) => ({
    "x-user-bff-key": user_bff,
    "x-user-client-ip": "127.0.0.1",
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
});

const agency = async (name: string) => {
    const user = await UserModel.create({
        email: `sub${++seq}@example.com`,
        name,
        status: "active",
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role: "agency" });
    await AgencyProfileModel.create({
        userId: user._id,
        slug: `sub-${seq}`,
        agencyName: name,
        tier: "listed",
    });
    await VerificationApplicationModel.create({
        agencyUserId: user._id,
        status: "verified",
        tier: "verified",
        checks: Object.fromEntries(verification_checks.map((check) => [check, 1])),
        checkMeta: {},
        documents: [],
        references: [],
        affiliated: false,
        version: 1,
        submittedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
        suspended: false,
    });
    const issued = await userSessionService.create(user, true);
    return { id: user._id.toString(), bearer: issued.token, user };
};

const inTx = <T>(work: (s: ClientSession) => Promise<T>) => withTransaction(work);
const fee = (category: "subscription" | "sponsorship", value: number) =>
    inTx((s) =>
        feeService.schedule(
            null,
            {
                category,
                value,
                effectiveFrom: new Date(),
                tax: "No tax",
                region: "All countries",
                keepExisting: true,
            },
            s,
        ),
    );

const post = (bearer: string, path: string, body: object = {}) =>
    request(app).post(`${prefix}${path}`).set(userHeaders(bearer)).send(body);
const get = (bearer: string, path: string) =>
    request(app).get(`${prefix}${path}`).set(userHeaders(bearer));

describe("subscription payment trigger (R6-09)", () => {
    it("refuses to start a payment when no subscription price is scheduled", async () => {
        const me = await agency("Price Missing Agency");
        const res = await post(me.bearer, "/market/subscription/payments", {});
        expect(res.status).toBe(412);
        expect(await PaymentIntentModel.countDocuments({})).toBe(0);
    });

    it("quotes the period price before the period row exists, so a payment can be started at all", async () => {
        await fee("subscription", 100_000);
        const me = await agency("Quoted Agency");

        // No subscription row yet: the screen must still know the price, or its start button stays disabled
        // and the first payment can never begin (found by the subscription browser journey).
        expect(await SubscriptionModel.countDocuments({})).toBe(0);
        const quoted = await get(me.bearer, "/market/subscription");
        expect(quoted.status).toBe(200);
        expect(quoted.body.data).toMatchObject({ amountMinor: 100_000, subscription: null });

        const started = await post(me.bearer, "/market/subscription/payments", {});
        expect(started.status).toBe(200);
        expect(started.body.data.amountMinor).toBe(100_000);
        // The row snapshots the same price the quote showed.
        const row = await SubscriptionModel.findOne({ agencyId: new Types.ObjectId(me.id) });
        expect(row?.amountMinor).toBe(100_000);
    });

    it("starts one sandbox checkout per period, verifies it, and grants no paid entitlement", async () => {
        await fee("subscription", 100_000);
        const me = await agency("Subscribed Agency");

        const started = await post(me.bearer, "/market/subscription/payments", {});
        expect(started.status).toBe(200);
        expect(started.body.data).toMatchObject({
            kind: "subscription_sandbox",
            status: "pending",
            sandbox: true,
            realMoneyReceived: false,
            amountMinor: 100_000,
        });
        const providerOrderId = started.body.data.providerOrderId as string;

        // A second start returns the same open attempt instead of creating a new one.
        const again = await post(me.bearer, "/market/subscription/payments", {});
        expect(again.status).toBe(200);
        expect(again.body.data.id).toBe(started.body.data.id);

        const verified = await post(me.bearer, "/market/payments/shurjopay/verify", {
            providerOrderId,
        });
        expect(verified.status).toBe(200);
        expect(verified.body.data).toMatchObject({
            status: "verified",
            kind: "subscription_sandbox",
        });

        const row = await SubscriptionModel.findOne({ agencyId: new Types.ObjectId(me.id) });
        expect(row?.paymentStatus).toBe("sandbox_paid");
        // A sandbox payment proves the flow; the subscription itself stays unpaid for entitlement purposes.
        expect(row?.status).toBe("pending_payment");
        expect(row?.sandbox).toBe(true);

        const status = await get(me.bearer, "/market/subscription");
        expect(status.status).toBe(200);
        expect(status.body.data).toMatchObject({
            paidEntitlement: false,
            billingConfigured: false,
            gate: "off",
            amountMinor: 100_000,
            capability: { recurring: false, manualCollection: true },
            subscription: { paymentStatus: "sandbox_paid", status: "pending_payment" },
        });
        // No real money moved and no revenue was recognised.
        expect(await LedgerEntryModel.countDocuments({ account: "revenue_subscription" })).toBe(0);
    });

    it("handles a duplicate callback and a re-verify idempotently without a second apply", async () => {
        await fee("subscription", 100_000);
        const me = await agency("Duplicate Callback Agency");
        const started = await post(me.bearer, "/market/subscription/payments", {});
        const providerOrderId = started.body.data.providerOrderId as string;

        const auditsBefore = await AuditEventModel.countDocuments({
            event: "money.subscription_payment_verified",
        });
        const first = await post(me.bearer, "/market/payments/verify", { providerOrderId });
        const second = await post(me.bearer, "/market/payments/verify", { providerOrderId });
        expect(first.body.data.status).toBe("verified");
        expect(second.status).toBe(200);
        expect(second.body.data.status).toBe("verified");
        expect(
            await SubscriptionModel.countDocuments({ agencyId: new Types.ObjectId(me.id) }),
        ).toBe(1);
        expect(
            await AuditEventModel.countDocuments({ event: "money.subscription_payment_verified" }),
        ).toBe(auditsBefore + 1);
    });

    it("leaves the period unpaid when the provider answers pending or failed, and allows a new attempt", async () => {
        await fee("subscription", 100_000);
        const me = await agency("Failed Payment Agency");
        const pendingStart = await post(me.bearer, "/market/subscription/payments", {});
        fakeState.verifyStatus = "pending";
        const pending = await post(me.bearer, "/market/payments/verify", {
            providerOrderId: pendingStart.body.data.providerOrderId,
        });
        expect(pending.status).toBe(200);
        expect(pending.body.data.status).toBe("pending");
        const rowAfterPending = await SubscriptionModel.findOne({
            agencyId: new Types.ObjectId(me.id),
        });
        expect(rowAfterPending?.paymentStatus).toBe("unpaid");

        // A new attempt is refused while the pending one is still open.
        expect((await post(me.bearer, "/market/subscription/payments", {})).status).toBe(200);

        fakeState.verifyStatus = "failed";
        const failed = await post(me.bearer, "/market/payments/verify", {
            providerOrderId: pendingStart.body.data.providerOrderId,
        });
        expect(failed.body.data.status).toBe("failed");
        expect(
            (await SubscriptionModel.findOne({ agencyId: new Types.ObjectId(me.id) }))
                ?.paymentStatus,
        ).toBe("unpaid");

        fakeState.verifyStatus = "verified";
        const retry = await post(me.bearer, "/market/subscription/payments", {});
        expect(retry.status).toBe(200);
        expect(retry.body.data.id).not.toBe(pendingStart.body.data.id);
    });

    it("fails the intent when the provider cannot be reached and reports a retryable error", async () => {
        await fee("subscription", 100_000);
        const me = await agency("Unavailable Agency");
        fakeState.initiateError = new PaymentProviderUnavailableError("timeout");
        const res = await post(me.bearer, "/market/subscription/payments", {});
        expect(res.status).toBe(503);
        const rows = await PaymentIntentModel.find({ kind: "subscription_sandbox" });
        expect(rows.some((row) => row.status === "failed")).toBe(true);
        expect(
            (await SubscriptionModel.findOne({ agencyId: new Types.ObjectId(me.id) }))
                ?.paymentStatus,
        ).toBe("unpaid");
    });
});

describe("sponsorship payment trigger (M-04)", () => {
    it("pays for an open campaign once, with the placement fee from the scheduled version", async () => {
        await fee("sponsorship", 500_000);
        const me = await agency("Sponsor Agency");
        // The campaign exists (the marketplace application flow is covered by its own suite); what this
        // test pins is the placement-fee collection for that campaign.
        const campaign = await CampaignModel.create({
            agencyId: new Types.ObjectId(me.id),
            categories: ["design"],
            status: "active",
            affiliated: false,
            affiliationDisclosed: false,
            startedAt: new Date(),
        });

        const started = await post(me.bearer, "/market/sponsorship/payments", {});
        expect(started.status).toBe(200);
        expect(started.body.data).toMatchObject({
            kind: "sponsorship_sandbox",
            amountMinor: 500_000,
            status: "pending",
        });

        const verified = await post(me.bearer, "/market/payments/shurjopay/verify", {
            providerOrderId: started.body.data.providerOrderId,
        });
        expect(verified.body.data.status).toBe("verified");
        const paid = await CampaignModel.findById(campaign._id);
        expect(paid?.paymentStatus).toBe("paid");
        expect(paid?.amountMinor).toBe(500_000);
        expect(paid?.paymentSandbox).toBe(true);

        // Already paid: a second checkout is refused.
        const again = await post(me.bearer, "/market/sponsorship/payments", {});
        expect(again.status).toBe(409);
    });

    it("refuses a sponsorship payment when the agency has no open campaign", async () => {
        const me = await agency("No Campaign Agency");
        const res = await post(me.bearer, "/market/sponsorship/payments", {});
        expect(res.status).toBe(404);
    });
});
