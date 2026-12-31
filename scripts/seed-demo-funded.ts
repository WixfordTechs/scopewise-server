#!/usr/bin/env tsx
/**
 * DEMO funded delivery: a demo project that has really been through the money path (development only).
 *
 *   pnpm seed:demo-funded
 *
 * Runs the real services in order on the demo accounts the marketplace seed created:
 * draft → publish → NDA → bid → hire → plan → accept → agreement read, accept, lock →
 * fund milestone 1 → submit → client approval (release) → fund milestone 2 → submit.
 * It stops with milestone 2 `submitted` and its money held, so the client screen has something to
 * approve and the ledger, invoices, documents and notifications all exist.
 *
 * The funding step is the partner's job in production: here it calls `moneyService.recordFunding`
 * directly (the same call the DB suites use). The live payment gate is untouched — no provider is
 * called and no card, checkout or webhook is involved.
 *
 * Safe by construction: refuses production, requires `SEED_DEMO_CONFIRM=yes` on a non-local database,
 * and is idempotent (one project, found by its title; a second run creates nothing).
 */
const demo = {
    clientEmail: "demo.client@scopewise.example",
    agencyEmail: "demo.agency.northwind@scopewise.example",
    title: "DEMO · Payroll app for a retail chain (funded)",
} as const;

/**
 * `SEED_DEMO_STAGE=ready` creates a second project that stops after the agreement is locked, with milestone 1
 * in progress and **unfunded** — the state a client can be shown paying through the ShurjoPay sandbox.
 */
const stage = process.env.SEED_DEMO_STAGE === "ready" ? "ready" : "funded";
const plan =
    stage === "ready"
        ? {
              title:
                  process.env.SEED_DEMO_TITLE ??
                  "DEMO · Timesheet app for a construction firm (ready to fund)",
              scope: [
                  "Crew timesheets by site",
                  "Approval by the site supervisor",
                  "Weekly export for payroll",
              ],
              budgetMinor: 42_000_000,
              domains: ["construction"],
              weeks: 8,
              bidAmountMinor: 40_000_000,
              bidNote: "Crew timesheets first, then supervisor approvals and the payroll export.",
              bidMilestones: [
                  { scope: "Crew timesheets and supervisor approval", sharePercent: 60 },
                  { scope: "Weekly payroll export", sharePercent: 40 },
              ],
              planMilestones: [
                  {
                      scope: "Crew timesheets and supervisor approval",
                      amountMinor: 24_000_000,
                      dueWeek: 4,
                  },
                  { scope: "Weekly payroll export", amountMinor: 16_000_000, dueWeek: 8 },
              ],
          }
        : {
              title: demo.title,
              scope: [
                  "Employee records and salary setup",
                  "Monthly payroll run with approvals",
                  "Payslip PDFs sent to each employee",
              ],
              budgetMinor: 48_000_000,
              domains: ["retail"],
              weeks: 8,
              bidAmountMinor: 46_000_000,
              bidNote:
                  "Two milestones: the payroll engine first, then payslips and the run approvals.",
              bidMilestones: [
                  { scope: "Payroll engine and salary setup", sharePercent: 60 },
                  { scope: "Payslip PDFs and the monthly run", sharePercent: 40 },
              ],
              planMilestones: [
                  { scope: "Payroll engine and salary setup", amountMinor: 27_600_000, dueWeek: 4 },
                  {
                      scope: "Payslip PDFs and the monthly run",
                      amountMinor: 18_400_000,
                      dueWeek: 8,
                  },
              ],
          };

const main = async (): Promise<number> => {
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { env } = await import("@config/env.js");
    const mongoose = (await import("mongoose")).default;

    if (env.isProduction) {
        console.error("Refusing to seed a funded demo project in production.");
        return 1;
    }
    const target = new URL(env.MONGODB_URI);
    const confirmed =
        process.env.SEED_DEMO_CONFIRM?.trim() === "yes" || target.hostname === "127.0.0.1";
    if (!confirmed) {
        console.error(
            `Refusing to write to ${target.hostname}. Re-run with SEED_DEMO_CONFIRM=yes.`,
        );
        return 1;
    }

    const { withTransaction } = await import("@shared/database/transaction.js");
    const { UserModel } = await import("@modules/user-auth/models/user.model.js");
    const { ProjectModel } = await import("@modules/marketplace/models/project.model.js");
    const { BidModel } = await import("@modules/marketplace/models/bid.model.js");
    const { MilestoneModel } = await import("@modules/delivery/models/milestone.model.js");
    const { marketFlowService } =
        await import("@modules/marketplace/services/market-flow.service.js");
    const { deliveryFlowService } =
        await import("@modules/delivery/services/delivery-flow.service.js");
    const { agreementService } = await import("@modules/delivery/services/agreement.service.js");
    const { moneyService } = await import("@modules/money/services/money.service.js");

    try {
        await connectDb();
        const client = await UserModel.findOne({ email: demo.clientEmail }).select("_id").lean();
        const agency = await UserModel.findOne({ email: demo.agencyEmail }).select("_id").lean();
        if (!client || !agency) {
            console.error("Run the marketplace demo seed first (the demo accounts are missing).");
            return 1;
        }
        const clientId = client._id.toString();
        const agencyId = agency._id.toString();

        const existing = await ProjectModel.findOne({ title: plan.title }).select("_id").lean();
        if (existing) {
            console.log(`The demo project "${plan.title}" already exists; nothing to do.`);
            return 0;
        }

        // 1. draft → published
        let projectId = "";
        await withTransaction(async (session) => {
            projectId = await marketFlowService.createDraft(
                clientId,
                {
                    title: plan.title,
                    scope: plan.scope,
                    budgetMinor: plan.budgetMinor,
                    stack: ["next", "node", "mongodb"],
                    domains: plan.domains,
                    desiredWeeks: plan.weeks,
                },
                session,
            );
            await marketFlowService.publish(clientId, projectId, session);
        });

        // 2. NDA → bid → hire
        await withTransaction(async (session) => {
            await marketFlowService.acceptNda(agencyId, projectId, session);
            await marketFlowService.bid(
                agencyId,
                projectId,
                {
                    amountMinor: plan.bidAmountMinor,
                    weeks: plan.weeks,
                    note: plan.bidNote,
                    leftOut: [],
                    milestones: plan.bidMilestones,
                    validDays: 14,
                },
                session,
            );
        });
        const bid = await BidModel.findOne({ projectId, agencyId }).select("_id").lean();
        if (!bid) throw new Error("The demo bid was not created.");
        await withTransaction(async (session) => {
            await marketFlowService.hire(clientId, bid._id.toString(), session);
        });

        // 3. plan → accept → agreement read, accept, lock
        await withTransaction(async (session) => {
            await deliveryFlowService.proposePlan(
                agencyId,
                projectId,
                plan.planMilestones,
                session,
            );
        });
        await withTransaction(async (session) => {
            await deliveryFlowService.acceptPlan(clientId, projectId, session);
            await agreementService.markRead(clientId, projectId, session);
            await agreementService.markRead(agencyId, projectId, session);
            await agreementService.accept(clientId, projectId, "127.0.0.1", session);
            await agreementService.accept(agencyId, projectId, "127.0.0.1", session);
            await agreementService.lock(clientId, projectId, session);
        });

        const milestones = await MilestoneModel.find({ projectId }).sort({ number: 1 }).lean();
        const first = milestones[0];
        const second = milestones[1];
        if (!first || !second) throw new Error("The plan did not create two milestones.");

        if (stage === "ready") {
            console.log(
                JSON.stringify(
                    {
                        target: `${target.hostname}/${new URL(env.MONGODB_URI).pathname.slice(1)}`,
                        projectId,
                        title: plan.title,
                        state: "agreement locked, milestone 1 in progress and unfunded (ready to pay in the browser)",
                    },
                    null,
                    1,
                ),
            );
            return 0;
        }

        // 4. milestone 1: fund (the partner's call) → submit → client approves (money released)
        await withTransaction(async (session) => {
            await moneyService.recordFunding(
                {
                    milestoneId: first._id.toString(),
                    partnerRef: `DEMO-FUND-${projectId}-1`,
                    via: "bKash",
                },
                session,
            );
        });
        await withTransaction(async (session) => {
            await deliveryFlowService.submit(
                agencyId,
                first._id.toString(),
                "Payroll engine with salary setup and the monthly run behind an approval step.",
                ["https://example.test/demo-preview/payroll-engine"],
                session,
            );
        });
        await withTransaction(async (session) => {
            await deliveryFlowService.approve(clientId, first._id.toString(), session);
        });

        // 5. milestone 2: fund → submit, and stop there so the client has something to approve
        await withTransaction(async (session) => {
            await moneyService.recordFunding(
                {
                    milestoneId: second._id.toString(),
                    partnerRef: `DEMO-FUND-${projectId}-2`,
                    via: "bKash",
                },
                session,
            );
        });
        await withTransaction(async (session) => {
            await deliveryFlowService.submit(
                agencyId,
                second._id.toString(),
                "Payslip PDFs and the monthly run, ready for your check.",
                ["https://example.test/demo-preview/payslips"],
                session,
            );
        });

        console.log(
            JSON.stringify(
                {
                    target: `${target.hostname}/${new URL(env.MONGODB_URI).pathname.slice(1)}`,
                    projectId,
                    title: plan.title,
                    milestones: milestones.map((m) => ({
                        number: m.number,
                        scope: m.scope,
                        amountMinor: m.amountMinor,
                    })),
                    state: "milestone 1 released, milestone 2 funded and submitted",
                },
                null,
                1,
            ),
        );
        return 0;
    } finally {
        await mongoose.disconnect().catch(() => undefined);
        await disconnectDb().catch(() => undefined);
    }
};

main().then(
    (code) => process.exit(code),
    (error) => {
        console.error("Funded demo seed failed", error);
        process.exit(1);
    },
);
