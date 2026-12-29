import type { Express } from "express";
import request from "supertest";
import { Types } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ReviewModel } from "@modules/review/models/review.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { PayoutModel } from "@modules/money/models/payout.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { hashPassword } from "@shared/security/password.service.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { connectIsolatedDb } from "./helpers.js";

const secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("overview");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        ReviewModel.init(),
        VerificationApplicationModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": secret,
    "x-staff-client-ip": `10.9.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const seed = async (email: string, role: StaffRole) =>
    staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });

const signIn = async (email: string): Promise<string> => {
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const overview = (token?: string, query = "") =>
    request(app)
        .get(`${prefix}/overview${query}`)
        .set({ ...bff(), ...(token ? { authorization: `Bearer ${token}` } : {}) });

describe("GET /api/v1/staff/overview", () => {
    it("returns the admin skeleton with the default 30-day period", async () => {
        const member = await seed("overview.admin@example.com", "admin");
        const token = await signIn(member.email);

        const res = await overview(token);

        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.statusCode).toBe(200);
        expect(res.body.data.viewer).toMatchObject({
            id: member._id.toString(),
            role: "admin",
        });
        expect(res.body.data.period).toBe(30);
        expect(res.body.data.variant).toBe("admin");
        expect(typeof res.body.data.generatedAt).toBe("string");
        // Money KPIs are real sums over the ledger/funds collections; an empty database is a real zero.
        expect(res.body.data.metrics.revenue).toEqual({ status: "available", value: 0 });
        expect(res.body.data.metrics.releasedToAgencies).toEqual({
            status: "available",
            value: 0,
        });
        expect(res.body.data.metrics.clientMoneyHeld).toEqual({ status: "available", value: 0 });
        expect(res.body.data.metrics.payoutsWaiting).toEqual({ status: "available", value: 0 });
        // M5, M8, M9 and M10 exist, so these are counted, not placeholders; an empty table is a real zero.
        expect(res.body.data.metrics.activeProjects).toEqual({ status: "available", value: 0 });
        expect(res.body.data.metrics.consultationsToday).toEqual({ status: "available", value: 0 });
        expect(res.body.data.metrics.openReviews).toEqual({ status: "available", value: 0 });
        expect(res.body.data.metrics.assignedToMe).toEqual({ status: "available", value: 0 });
        expect(res.body.data.metrics.medianTurnaround).toMatchObject({
            status: "pending",
            milestone: "RQ-13",
        });
        expect(res.body.data.metrics.agenciesToVet).toEqual({ status: "available", value: 0 });
        expect(res.body.data.sections.oldestReviews).toEqual({ status: "available", items: [] });
        // R7-01: both funnels are real aggregates now (empty counts on a fresh database).
        expect(res.body.data.sections.clientFunnel).toMatchObject({ status: "available" });
        expect(
            (res.body.data.sections.clientFunnel.rows as { label: string }[]).map((r) => r.label),
        ).toEqual([
            "Leads",
            "Briefs",
            "Locked scopes",
            "Published projects",
            "Hired",
            "First funded milestone",
        ]);
        expect(
            (res.body.data.sections.agencyFunnel.rows as { label: string }[]).map((r) => r.label),
        ).toEqual(["Applications", "Verified", "Bids placed", "Shortlisted", "Won"]);
        // RQ-13: nothing assigns due dates yet, so "at risk" must not be invented.
        expect(res.body.data.metrics.slaAtRisk).toMatchObject({
            status: "pending",
            milestone: "RQ-13",
        });
    });

    it("returns the analyst variant for an analyst without leaking the admin-only sections", async () => {
        const member = await seed("overview.analyst@example.com", "analyst");
        const token = await signIn(member.email);

        const res = await overview(token);

        expect(res.status).toBe(200);
        expect(res.body.data.variant).toBe("analyst");
        expect(res.body.data.viewer.role).toBe("analyst");
        // An analyst cannot open the moderation, CRM or money screens, so those stay unavailable.
        expect(res.body.data.metrics.activeProjects).toMatchObject({ status: "pending" });
        expect(res.body.data.metrics.consultationsToday).toMatchObject({ status: "pending" });
        expect(res.body.data.metrics.revenue).toMatchObject({
            status: "pending",
            reason: "Your role cannot open the money screens.",
        });
        expect(res.body.data.sections.clientFunnel).toMatchObject({ status: "pending" });
    });

    it("accepts exactly the UI periods", async () => {
        const member = await seed("overview.periods@example.com", "admin");
        const token = await signIn(member.email);

        for (const period of [7, 30, 90]) {
            const res = await overview(token, `?period=${period}`);
            expect(res.status).toBe(200);
            expect(res.body.data.period).toBe(period);
        }
    });

    it("rejects an unsupported period with the standard error envelope", async () => {
        const member = await seed("overview.invalid@example.com", "admin");
        const token = await signIn(member.email);

        for (const query of ["?period=14", "?period=abc", "?period=7&extra=1"]) {
            const res = await overview(token, query);
            expect(res.status).toBe(400);
            expect(res.body.success).toBe(false);
            expect(res.body.error.code).toBe("VALIDATION_FAILED");
        }
    });

    it("requires a valid staff session", async () => {
        expect((await overview()).status).toBe(401);
        expect((await overview("not-a-real-token")).status).toBe(401);
    });

    it("forbids roles that do not hold the review permission", async () => {
        for (const role of ["finance", "support"] as const) {
            const member = await seed(`overview.${role}@example.com`, role);
            const token = await signIn(member.email);
            const res = await overview(token);
            expect([role, res.status]).toEqual([role, 403]);
            expect(res.body.error.code).toBe("FORBIDDEN");
        }
    });
});

describe("overview money metrics come from authoritative records", () => {
    const entry = (over: {
        txKey: string;
        line: number;
        account: "partner_cash" | "revenue_transaction" | "revenue_subscription" | "client_held";
        direction: "credit" | "debit";
        amountMinor: number;
        postedAt: Date;
        stream?: "transaction" | "subscription" | null;
        partyId?: Types.ObjectId | null;
    }) => ({
        txKey: over.txKey,
        line: over.line,
        account: over.account,
        direction: over.direction,
        amountMinor: over.amountMinor,
        currency: "BDT" as const,
        refType: "overview-test",
        refId: new Types.ObjectId(),
        partyId: over.partyId ?? null,
        stream: over.stream ?? null,
        feeVersion: null,
        memo: "overview metric test",
        reversal: false,
        postedAt: over.postedAt,
    });

    it("sums revenue and releases for the period, held balances and payouts waiting", async () => {
        const member = await seed("overview.money@example.com", "admin");
        const token = await signIn(member.email);
        const now = new Date();
        const old = new Date(now.getTime() - 45 * 86_400_000);
        const party = new Types.ObjectId();

        await LedgerEntryModel.create([
            entry({
                txKey: "overview-rev-1",
                line: 0,
                account: "revenue_transaction",
                direction: "credit",
                amountMinor: 12_500,
                stream: "transaction",
                postedAt: now,
            }),
            entry({
                txKey: "overview-rev-1",
                line: 1,
                account: "partner_cash",
                direction: "debit",
                amountMinor: 12_500,
                postedAt: now,
            }),
            entry({
                txKey: "overview-rev-2",
                line: 0,
                account: "revenue_transaction",
                direction: "debit",
                amountMinor: 2_500,
                stream: "transaction",
                postedAt: now,
            }),
            entry({
                txKey: "overview-rev-2",
                line: 1,
                account: "partner_cash",
                direction: "credit",
                amountMinor: 2_500,
                postedAt: now,
            }),
            entry({
                txKey: "overview-sub-1",
                line: 0,
                account: "revenue_subscription",
                direction: "credit",
                amountMinor: 5_000,
                stream: "subscription",
                postedAt: now,
            }),
            entry({
                txKey: "overview-sub-1",
                line: 1,
                account: "partner_cash",
                direction: "debit",
                amountMinor: 5_000,
                postedAt: now,
            }),
            entry({
                txKey: "overview-old-rev",
                line: 0,
                account: "revenue_transaction",
                direction: "credit",
                amountMinor: 90_000,
                stream: "transaction",
                postedAt: old,
            }),
            entry({
                txKey: "overview-held",
                line: 0,
                account: "client_held",
                direction: "credit",
                amountMinor: 800_000,
                partyId: party,
                postedAt: now,
            }),
            entry({
                txKey: "overview-held",
                line: 1,
                account: "partner_cash",
                direction: "debit",
                amountMinor: 800_000,
                postedAt: now,
            }),
        ]);

        const fund = (at: Date, agencyMinor: number) => ({
            milestoneId: new Types.ObjectId(),
            projectId: new Types.ObjectId(),
            clientId: party,
            agencyId: new Types.ObjectId(),
            amountMinor: 1_000_000,
            via: "partner",
            partnerRef: `overview-ref-${at.getTime()}-${agencyMinor}`,
            fundedAt: at,
            status: "released" as const,
            release: {
                how: "client" as const,
                agencyMinor,
                feeMinor: 0,
                refundMinor: 0,
                feeVersion: 1,
                disputeId: null,
                at,
            },
        });
        await FundModel.create([fund(now, 500_000), fund(old, 999_000)]);
        await PayoutModel.create([
            {
                agencyId: new Types.ObjectId(),
                amountMinor: 100_000,
                method: "bKash",
                accountName: "Agency",
                methodVerified: true,
                status: "review",
            },
            {
                agencyId: new Types.ObjectId(),
                amountMinor: 200_000,
                method: "Bank transfer",
                accountName: "Agency",
                methodVerified: true,
                status: "review",
            },
            {
                agencyId: new Types.ObjectId(),
                amountMinor: 300_000,
                method: "Nagad",
                accountName: "Agency",
                methodVerified: true,
                status: "paid",
            },
        ]);

        const res = await overview(token, "?period=30");
        expect(res.status).toBe(200);
        expect(res.body.data.metrics.revenue).toEqual({ status: "available", value: 15_000 });
        expect(res.body.data.metrics.releasedToAgencies).toEqual({
            status: "available",
            value: 500_000,
        });
        expect(res.body.data.metrics.clientMoneyHeld).toEqual({
            status: "available",
            value: 800_000,
        });
        expect(res.body.data.metrics.payoutsWaiting).toEqual({ status: "available", value: 2 });

        const wider = await overview(token, "?period=90");
        expect(wider.body.data.metrics.revenue).toEqual({
            status: "available",
            value: 105_000,
        });
        expect(wider.body.data.metrics.releasedToAgencies).toEqual({
            status: "available",
            value: 1_499_000,
        });
    });
});

describe("overview counts real queues (M4-T03)", () => {
    let sequence = 0;
    const seedReview = (overrides: Record<string, unknown> = {}) => {
        sequence += 1;
        return ReviewModel.create({
            reference: `R-${7000 + sequence}`,
            status: "open",
            version: 1,
            type: "scope",
            confidence: 62,
            language: "en",
            brief: "A booking platform.",
            clientSnapshot: { name: `Client ${sequence}`, company: `Company ${sequence}` },
            projectSnapshot: { title: `Project ${sequence}` },
            items: [
                {
                    itemId: "item-1",
                    featureKey: "base",
                    name: "Accounts",
                    status: "confirmed",
                    hours: { o: 40, m: 60, p: 90 },
                },
            ],
            openQuestions: [],
            answeredQuestions: [],
            note: "",
            estimate: { buildHours: 60, lowMinor: 210_000, highMinor: 320_000, currency: "BDT" },
            createdBy: new Types.ObjectId(),
            ...overrides,
        });
    };

    it("counts open work, my own queue and the oldest reviews, and ignores closed ones", async () => {
        const analyst = await seed("overview.real@example.com", "analyst");
        const token = await signIn(analyst.email);
        const before = (await overview(token)).body.data.metrics.openReviews.value as number;

        const oldest = await seedReview({ createdAt: new Date("2026-01-01T00:00:00Z") });
        await seedReview({ ownerId: analyst._id });
        await seedReview({ status: "approved" });
        await VerificationApplicationModel.create({
            agencyUserId: new Types.ObjectId(),
            status: "new",
            tier: "listed",
            checks: {},
            checkMeta: {},
            documents: [],
            references: [],
            version: 1,
        });
        await VerificationApplicationModel.create({
            agencyUserId: new Types.ObjectId(),
            status: "more",
            tier: "listed",
            checks: {},
            checkMeta: {},
            documents: [],
            references: [],
            version: 1,
        });

        const res = await overview(token);

        expect(res.status).toBe(200);
        expect(res.body.data.metrics.openReviews.value).toBe(before + 2);
        expect(res.body.data.metrics.assignedToMe.value).toBe(1);
        // `more` is waiting on the agency, so it is not work for the analyst.
        expect(res.body.data.metrics.agenciesToVet.value).toBe(1);
        const items = res.body.data.sections.oldestReviews.items as { id: string }[];
        expect(items[0]?.id).toBe(oldest._id.toString());
        expect(items.length).toBeLessThanOrEqual(5);
        // Summaries only: no brief or scope text reaches the dashboard.
        expect(JSON.stringify(items)).not.toContain("A booking platform.");
    });
});
