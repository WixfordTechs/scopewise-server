/**
 * Test-only money fixture for the admin browser harness (throwaway database only).
 *
 * Actions:
 *   E2E_ACTION=seed   creates a deterministic money scenario on the throwaway replica set: a verified agency
 *                     owed real ledger money, a payout request waiting in review, and a client refund request
 *                     waiting for staff approval against a still-held milestone payment.
 *   E2E_ACTION=state  read-only snapshot: payout, refund, the payout's ledger keys and the ledger balances with
 *                     the integrity verdict, so a browser test can assert the financial result.
 *
 * Refuses production. Never exposed over HTTP and never called by application code.
 */
const moneyMinor = 5_000_000;
const payoutMinor = 1_000_000;
const refundMinor = 1_500_000;

const main = async (): Promise<number> => {
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { env } = await import("@config/env.js");
    const action = process.env.E2E_ACTION?.trim() ?? "seed";
    if (env.isProduction) {
        console.error("Refusing to run the e2e money fixture in production.");
        return 1;
    }

    try {
        await connectDb();
        if (action === "seed") return await seed();
        if (action === "state") return await state();
        console.error(`Unknown E2E_ACTION: ${action}`);
        return 1;
    } finally {
        await disconnectDb();
    }
};

const seed = async (): Promise<number> => {
    const { Types } = await import("mongoose");
    const { withTransaction } = await import("@shared/database/transaction.js");
    const { UserModel } = await import("@modules/user-auth/models/user.model.js");
    const { UserRoleModel } = await import("@modules/user-auth/models/user-role.model.js");
    const { AgencyProfileModel } = await import("@modules/profile/models/agency-profile.model.js");
    const { ProjectModel } = await import("@modules/marketplace/models/project.model.js");
    const { MilestoneModel } = await import("@modules/delivery/models/milestone.model.js");
    const { VerificationApplicationModel } =
        await import("@modules/verification/models/verification-application.model.js");
    const { verification_checks } = await import("@modules/profile/models/client-profile.model.js");
    const { feeService } = await import("@modules/money/services/fee.service.js");
    const { moneyService } = await import("@modules/money/services/money.service.js");
    const { refundService } = await import("@modules/money/services/refund.service.js");
    const { PayoutModel } = await import("@modules/money/models/payout.model.js");
    const { RefundModel } = await import("@modules/money/models/refund.model.js");

    const stamp = Date.now();
    const agencyName = `E2E Money Studio ${stamp}`;

    const client = await UserModel.create({
        email: `e2e-money-client-${stamp}@example.test`,
        name: "E2E Money Client",
        status: "active",
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: client._id, role: "client" });

    const agency = await UserModel.create({
        email: `e2e-money-agency-${stamp}@example.test`,
        name: agencyName,
        status: "active",
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: agency._id, role: "agency" });
    await AgencyProfileModel.create({
        userId: agency._id,
        slug: `e2e-money-${stamp}`,
        agencyName,
        tier: "listed",
    });
    await VerificationApplicationModel.create({
        agencyUserId: agency._id,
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

    await withTransaction((session) =>
        feeService.schedule(
            null,
            {
                category: "transaction",
                value: 500,
                effectiveFrom: new Date(),
                tax: "No tax",
                region: "All countries",
                keepExisting: true,
            },
            session,
        ),
    );

    // Milestone 1: funded and released to the agency, so the agency is genuinely owed ledger money.
    const paidProject = await ProjectModel.create({
        clientId: client._id,
        agencyId: agency._id,
        title: `E2E money payout project ${stamp}`,
        budgetMinor: moneyMinor * 2,
        status: "published",
    });
    const paidMilestone = await MilestoneModel.create({
        projectId: paidProject._id,
        number: 1,
        scope: "Paid work",
        amountMinor: moneyMinor,
        // Submitted, so the client can release it to the agency (a release needs a submitted milestone).
        state: "submitted",
        submittedAt: new Date(),
    });
    const fundId = await withTransaction((session) =>
        moneyService.recordFunding(
            { milestoneId: paidMilestone.id, partnerRef: `E2E-MONEY-${stamp}`, via: "bKash" },
            session,
        ),
    );
    await withTransaction((session) =>
        moneyService.releaseByClient(client._id.toString(), fundId, session),
    );

    const payoutId = await withTransaction((session) =>
        moneyService.requestPayout(
            {
                agencyId: agency._id.toString(),
                amountMinor: payoutMinor,
                method: "bKash",
                accountName: agencyName,
                methodVerified: true,
            },
            session,
        ),
    );

    // Milestone 2: funded and still held, with a client refund request waiting for staff approval.
    const refundProject = await ProjectModel.create({
        clientId: client._id,
        agencyId: agency._id,
        title: `E2E money refund project ${stamp}`,
        budgetMinor: moneyMinor * 2,
        status: "published",
    });
    const refundMilestone = await MilestoneModel.create({
        projectId: refundProject._id,
        number: 1,
        scope: "Refundable work",
        amountMinor: moneyMinor,
        state: "in_progress",
    });
    const refundFundId = await withTransaction((session) =>
        moneyService.recordFunding(
            { milestoneId: refundMilestone.id, partnerRef: `E2E-REFUND-${stamp}`, via: "bKash" },
            session,
        ),
    );
    const refund = await withTransaction((session) =>
        refundService.requestForClient(
            client._id.toString(),
            refundMilestone.id,
            { amountMinor: refundMinor, reason: "The milestone work was not started." },
            session,
        ),
    );

    const payout = await PayoutModel.findById(payoutId).lean().exec();
    const refundRow = await RefundModel.findById(refund.id).lean().exec();

    console.log(
        JSON.stringify({
            agencyId: agency._id.toString(),
            agencyName,
            clientId: client._id.toString(),
            payoutId,
            payoutStatus: payout?.status,
            payoutAmountMinor: payout?.amountMinor,
            refundId: refund.id,
            refundStatus: refundRow?.status,
            refundAmountMinor: refundRow?.amountMinor,
            refundFundId,
            types: Types.ObjectId.isValid(payoutId),
        }),
    );
    return 0;
};

const state = async (): Promise<number> => {
    const { Types } = await import("mongoose");
    const { PayoutModel } = await import("@modules/money/models/payout.model.js");
    const { RefundModel } = await import("@modules/money/models/refund.model.js");
    const { LedgerEntryModel } = await import("@modules/money/models/ledger-entry.model.js");
    const { FundModel } = await import("@modules/money/models/fund.model.js");
    const { ledgerService } = await import("@modules/money/services/ledger.service.js");

    const payoutId = process.env.E2E_PAYOUT_ID?.trim() ?? "";
    const refundId = process.env.E2E_REFUND_ID?.trim() ?? "";
    if (!Types.ObjectId.isValid(payoutId) || !Types.ObjectId.isValid(refundId)) {
        console.error("E2E_PAYOUT_ID and E2E_REFUND_ID must be valid ids.");
        return 1;
    }
    const payout = await PayoutModel.findById(payoutId).lean().exec();
    const refund = await RefundModel.findById(refundId).lean().exec();
    const keys = await LedgerEntryModel.find({ refId: new Types.ObjectId(payoutId) }).distinct(
        "txKey",
    );
    const balances = await ledgerService.balances();
    const integrity = await ledgerService.integrity();
    const funds = await FundModel.find().select({ status: 1, amountMinor: 1 }).lean().exec();
    console.log(
        JSON.stringify({
            payout: payout
                ? {
                      status: payout.status,
                      attempts: payout.attempts ?? 0,
                      simulated: payout.simulated,
                      simulation: payout.simulation,
                      paidAt: payout.paidAt ?? null,
                      reconciliationRef: payout.reconciliationRef ?? null,
                  }
                : null,
            refund: refund
                ? {
                      status: refund.status,
                      simulation: refund.simulation ?? null,
                      providerRef: refund.providerRef ?? null,
                      amountMinor: refund.amountMinor,
                  }
                : null,
            payoutLedgerKeys: keys.sort(),
            balances,
            integrity,
            funds: funds.map((fund) => ({ status: fund.status, amountMinor: fund.amountMinor })),
        }),
    );
    return 0;
};

main().then(
    (code) => process.exit(code),
    (error) => {
        console.error("E2E money fixture failed", error);
        process.exit(1);
    },
);
