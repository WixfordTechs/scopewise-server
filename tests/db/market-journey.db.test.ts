import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTransaction } from "@shared/database/transaction.js";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserNotificationModel } from "@modules/notifications/models/user-notification.model.js";
import { userSessionService } from "@modules/user-auth/services/user-session.service.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { verification_checks } from "@modules/profile/models/client-profile.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { DisputeModel } from "@modules/delivery/models/dispute.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { FeeVersionModel } from "@modules/money/models/fee-version.model.js";
import { InvoiceModel } from "@modules/money/models/invoice.model.js";
import { InvoiceSequenceModel } from "@modules/money/models/invoice-sequence.model.js";
import { MoneyLockModel } from "@modules/money/models/money-lock.model.js";
import { RefundModel } from "@modules/money/models/refund.model.js";
import { MessageModel } from "@modules/messaging/models/message.model.js";
import { LibraryFeatureModel } from "@modules/library/models/library-feature.model.js";
import { moneySettingsService } from "@modules/money/services/money-settings.service.js";
import { feeService } from "@modules/money/services/fee.service.js";
import { moneyService } from "@modules/money/services/money.service.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";
import { driveOutbox } from "./outbox-drive.js";

/**
 * P10 customer journey against a real replica set: draft → publish → bid → shortlist → hire → plan → accept → fund
 * (by the future partner, here directly) → submit → approve, with ownership checks, the contact filter, the
 * eligibility gate, idempotent replay and the project closing when the last milestone is approved.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("market");
    await Promise.all([
        AuditEventModel.init(),
        OutboxModel.init(),
        IdempotencyModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserNotificationModel.init(),
        ProjectModel.init(),
        BidModel.init(),
        MilestoneModel.init(),
        FundModel.init(),
        LedgerEntryModel.init(),
        FeeVersionModel.init(),
        InvoiceModel.init(),
        InvoiceSequenceModel.init(),
        MoneyLockModel.init(),
        RefundModel.init(),
        VerificationApplicationModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
    await withTransaction((s) =>
        feeService.schedule(
            null,
            {
                category: "transaction",
                value: 100,
                effectiveFrom: new Date(),
                tax: "No tax",
                region: "All countries",
                keepExisting: true,
            },
            s,
        ),
    );
});
afterAll(async () => {
    await cleanup();
});

const headers = (token: string, withKey = true) => ({
    "x-user-bff-key": user_bff,
    "x-user-client-ip": `10.7.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`,
    authorization: `Bearer ${token}`,
    ...(withKey
        ? { "idempotency-key": `7a1b3c4d-4444-4333-8444-${String(++seq).padStart(12, "0")}` }
        : {}),
});
const person = async (role: "client" | "agency", name: string) => {
    const user = await UserModel.create({
        email: `mj${++seq}@example.com`,
        name,
        status: "active",
        passwordHash: await hashPassword("Strong-Pass-1"),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    const session = await userSessionService.create(user, true);
    return { id: user.id as string, _id: user._id, token: session.token };
};
const verify = async (agency: { _id: Types.ObjectId }, name: string) => {
    await AgencyProfileModel.create({ userId: agency._id, agencyName: name, slug: `s-${++seq}` });
    await VerificationApplicationModel.create({
        agencyUserId: agency._id,
        status: "verified",
        tier: "verified",
        checks: Object.fromEntries(verification_checks.map((c) => [c, 1])),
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
};
const post = (t: string, path: string, body: object = {}) =>
    request(app).post(`${prefix}${path}`).set(headers(t)).send(body);
const get = (t: string, path: string) =>
    request(app).get(`${prefix}${path}`).set(headers(t, false));

const scenario = async () => {
    const client = await person("client", "Client Co");
    const agency = await person("agency", "Studio One");
    await verify(agency, "Studio One");
    const created = await post(client.token, "/market/projects", {
        title: "Build a client portal",
        scope: ["Login", "Dashboard"],
        budgetMinor: 60_000_000,
    });
    expect(created.status).toBe(200);
    const projectId = created.body.data.id as string;
    expect((await post(client.token, `/market/projects/${projectId}/publish`)).status).toBe(200);
    return { client, agency, projectId };
};

const outline = [
    { scope: "Design and setup", sharePercent: 40 },
    { scope: "Build and launch", sharePercent: 60 },
];

describe("marketplace journey (P10)", () => {
    it("runs project → bid → hire → plan → fund → submit → approve → next → closed", async () => {
        const { client, agency, projectId } = await scenario();

        const browse = await get(agency.token, "/market/browse");
        expect(browse.status).toBe(200);
        const seen = browse.body.data.projects.find((p: { id: string }) => p.id === projectId);
        expect(seen).toMatchObject({ role: "agency", hired: false });
        expect(JSON.stringify(seen)).not.toContain(client.id);
        // A word from a scope line finds the project even though the title does not carry it.
        const byScope = await get(agency.token, "/market/browse?q=Dashboard");
        expect(byScope.body.data.projects.map((p: { id: string }) => p.id)).toContain(projectId);
        expect(
            (await get(agency.token, "/market/browse?q=zzznotfound")).body.data.projects,
        ).toEqual([]);

        const bid = await post(agency.token, `/market/projects/${projectId}/bids`, {
            milestones: outline,
            deviationReason: "Priced for this test scenario only.",
            amountMinor: 50_000_000,
            weeks: 8,
            note: "We can start next week",
        });
        expect(bid.status).toBe(200);
        const bidId = bid.body.data.id as string;
        expect(
            (
                await post(agency.token, `/market/projects/${projectId}/bids`, {
                    milestones: outline,
                    deviationReason: "Priced for this test scenario only.",
                    amountMinor: 1,
                    weeks: 1,
                })
            ).status,
        ).toBe(409);

        const bids = await get(client.token, `/market/projects/${projectId}/bids`);
        expect(bids.body.data.bids[0]).toMatchObject({ agency: "Studio One", status: "submitted" });
        expect((await post(client.token, `/market/bids/${bidId}/shortlist`)).status).toBe(200);
        expect((await post(client.token, `/market/bids/${bidId}/hire`)).status).toBe(200);
        // D3: a bid can be withdrawn until the client hires, never after.
        expect((await post(agency.token, `/market/bids/${bidId}/withdraw`)).status).toBe(409);
        expect((await post(client.token, `/market/bids/${bidId}/hire`)).status).toBe(409);

        const plan = await post(agency.token, `/market/projects/${projectId}/plan`, {
            milestones: [
                { scope: "Login and accounts", amountMinor: 20_000_000 },
                { scope: "Dashboard", amountMinor: 20_000_000 },
            ],
        });
        expect(plan.status).toBe(400); // 40M does not match the 50M bid
        expect(
            (
                await post(agency.token, `/market/projects/${projectId}/plan`, {
                    milestones: [
                        { scope: "Login and accounts", amountMinor: 20_000_000 },
                        { scope: "Dashboard", amountMinor: 30_000_000 },
                    ],
                })
            ).status,
        ).toBe(200);
        expect((await post(agency.token, `/market/projects/${projectId}/plan/accept`)).status).toBe(
            403,
        );
        expect((await post(client.token, `/market/projects/${projectId}/plan/accept`)).status).toBe(
            200,
        );
        expect((await post(client.token, `/market/projects/${projectId}/plan/accept`)).status).toBe(
            409,
        );

        const detail = await get(client.token, `/market/projects/${projectId}`);
        const [m1, m2] = detail.body.data.milestones as { id: string; state: string }[];
        expect([m1?.state, m2?.state]).toEqual(["in_progress", "planned"]);

        // Nothing is funded yet, so a submit waits for the payment partner (412).
        expect(
            (
                await post(agency.token, `/market/milestones/${m1?.id}/submit`, {
                    note: "All done here",
                })
            ).status,
        ).toBe(412);
        const fundId = await withTransaction((s) =>
            moneyService.recordFunding(
                { milestoneId: m1!.id, partnerRef: `PR-${++seq}`, via: "bKash" },
                s,
            ),
        );
        expect(
            (
                await post(client.token, `/market/milestones/${m1?.id}/submit`, {
                    note: "All done here",
                })
            ).status,
        ).toBe(403);
        expect(
            (
                await post(agency.token, `/market/milestones/${m1?.id}/submit`, {
                    note: "All done here",
                })
            ).status,
        ).toBe(200);
        expect(
            (
                await post(client.token, `/market/milestones/${m1?.id}/changes`, {
                    note: "Fix the login page",
                })
            ).status,
        ).toBe(200);
        expect(
            (
                await post(agency.token, `/market/milestones/${m1?.id}/submit`, {
                    note: "Fixed the login page",
                })
            ).status,
        ).toBe(200);
        expect((await post(client.token, `/market/milestones/${m1?.id}/approve`)).status).toBe(200);

        expect((await FundModel.findById(fundId))?.status).toBe("released");
        const after = await get(client.token, `/market/projects/${projectId}`);
        expect(after.body.data.milestones.map((m: { state: string }) => m.state)).toEqual([
            "approved",
            "in_progress",
        ]);

        await withTransaction((s) =>
            moneyService.recordFunding(
                { milestoneId: m2!.id, partnerRef: `PR-${++seq}`, via: "bKash" },
                s,
            ),
        );
        await post(agency.token, `/market/milestones/${m2?.id}/submit`, {
            note: "Dashboard delivered",
        });
        expect((await post(client.token, `/market/milestones/${m2?.id}/approve`)).status).toBe(200);
        expect((await ProjectModel.findById(projectId))?.status).toBe("closed");
        expect((await ledgerOk()).ok).toBe(true);

        // The agency's earnings statement: one line per released milestone, net of the fee, with the
        // total. What it says it received is the gross less the fee on every line.
        const earnings = await get(agency.token, "/market/wallet/earnings?limit=10");
        expect(earnings.status).toBe(200);
        expect(earnings.body.data.items).toHaveLength(2);
        for (const line of earnings.body.data.items as {
            grossMinor: number;
            feeMinor: number;
            netMinor: number;
            projectTitle: string;
        }[]) {
            expect(line.netMinor).toBe(line.grossMinor - line.feeMinor);
            expect(line.projectTitle).toBe("Build a client portal");
        }
        const netTotal = (earnings.body.data.items as { netMinor: number }[]).reduce(
            (sum, line) => sum + line.netMinor,
            0,
        );
        expect(earnings.body.data.totalMinor).toBe(netTotal);
        expect(netTotal).toBeLessThan(50_000_000);
        expect((await get(client.token, "/market/wallet/earnings")).status).toBe(403);

        expect(
            (await get(client.token, `/market/projects/${projectId}`)).body.data.review,
        ).toBeNull();
        const review = await post(client.token, `/market/projects/${projectId}/review`, {
            stars: 5,
            text: "Great work, on time",
        });
        expect(review.status).toBe(200);
        expect(
            (
                await post(client.token, `/market/projects/${projectId}/review`, {
                    stars: 4,
                    text: "Second try here",
                })
            ).status,
        ).toBe(409);
        // The client sees the review they sent on the project; the hired agency does not read it there.
        const sent = (await get(client.token, `/market/projects/${projectId}`)).body.data.review;
        expect({ stars: sent.stars, status: sent.status }).toEqual({
            stars: 5,
            status: "pending",
        });
        expect(
            (await get(agency.token, `/market/projects/${projectId}`)).body.data.review,
        ).toBeNull();
        await driveOutbox();
        expect(
            await UserNotificationModel.countDocuments({
                userId: agency._id,
                kind: "market.hired",
            }),
        ).toBe(1);
        // Closing the project tells both sides once: the client (review the agency) and the agency.
        for (let tick = 0; tick < 3; tick += 1) await driveOutbox();
        expect(
            await UserNotificationModel.countDocuments({
                userId: client._id,
                kind: "market.project_completed",
            }),
        ).toBe(1);
        expect(
            await UserNotificationModel.countDocuments({
                userId: agency._id,
                kind: "market.project_completed",
            }),
        ).toBe(1);
    });

    it("keeps strangers out with 404, the wrong role out with 403, and replays a command once", async () => {
        const { client, agency, projectId } = await scenario();
        const other = await person("client", "Other Client");
        const otherAgency = await person("agency", "Other Agency");
        await verify(otherAgency, "Other Agency");

        expect((await get(other.token, `/market/projects/${projectId}`)).status).toBe(404);
        expect((await get(other.token, `/market/projects/${projectId}/bids`)).status).toBe(404);
        expect((await post(other.token, `/market/projects/${projectId}/publish`)).status).toBe(404);
        expect((await get(client.token, "/market/browse")).status).toBe(403);
        expect(
            (
                await post(client.token, `/market/projects/${projectId}/bids`, {
                    milestones: outline,
                    deviationReason: "Priced for this test scenario only.",
                    amountMinor: 1,
                    weeks: 1,
                })
            ).status,
        ).toBe(403);
        expect((await get(client.token, "/market/projects/not-an-id")).status).toBe(404);

        const bid = await post(otherAgency.token, `/market/projects/${projectId}/bids`, {
            milestones: outline,
            deviationReason: "Priced for this test scenario only.",
            amountMinor: 40_000_000,
            weeks: 6,
        });
        const bidId = bid.body.data.id as string;
        expect((await post(other.token, `/market/bids/${bidId}/hire`)).status).toBe(404);
        const key = headers(client.token);
        const first = await request(app)
            .post(`${prefix}/market/bids/${bidId}/shortlist`)
            .set(key)
            .send({});
        const replay = await request(app)
            .post(`${prefix}/market/bids/${bidId}/shortlist`)
            .set(key)
            .send({});
        expect([first.status, replay.status]).toEqual([200, 200]);
        expect(await BidModel.countDocuments({ _id: bidId, status: "shortlisted" })).toBe(1);

        // Hiring one rejects the others and closes the project to new bids.
        const second = await post(agency.token, `/market/projects/${projectId}/bids`, {
            milestones: outline,
            deviationReason: "Priced for this test scenario only.",
            amountMinor: 45_000_000,
            weeks: 5,
        });
        expect((await post(client.token, `/market/bids/${second.body.data.id}/hire`)).status).toBe(
            200,
        );
        expect((await BidModel.findById(bidId))?.status).toBe("rejected");
        expect(
            (
                await post(otherAgency.token, `/market/projects/${projectId}/bids`, {
                    milestones: outline,
                    deviationReason: "Priced for this test scenario only.",
                    amountMinor: 1,
                    weeks: 1,
                })
            ).status,
        ).toBe(404);
        expect((await get(otherAgency.token, `/market/projects/${projectId}`)).status).toBe(404);
        expect((await get(agency.token, `/market/projects/${projectId}`)).body.data.role).toBe(
            "hired_agency",
        );
    });

    it("filters contact details, needs a ready draft, and refuses agencies that are not verified", async () => {
        const client = await person("client", "Client Co");
        const rookie = await person("agency", "Rookie");
        const leak = await post(client.token, "/market/projects", {
            title: "Call me on 01712345678",
            scope: ["x1"],
            budgetMinor: 1000,
        });
        expect(leak.status).toBe(400);
        expect(JSON.stringify(leak.body)).toContain("contact");
        const empty = await post(client.token, "/market/projects", {
            title: "A fine title",
            scope: [],
            budgetMinor: 1000,
        });
        expect(
            (await post(client.token, `/market/projects/${empty.body.data.id}/publish`)).status,
        ).toBe(400);
        expect((await get(rookie.token, "/market/browse")).status).toBe(412);
        const { projectId } = await scenario();
        const ok = await person("agency", "Verified");
        await verify(ok, "Verified");
        const bad = await post(ok.token, `/market/projects/${projectId}/bids`, {
            milestones: outline,
            deviationReason: "Priced for this test scenario only.",
            amountMinor: 1000,
            weeks: 2,
            note: "mail me at a@b.com",
        });
        expect(bad.status).toBe(400);
        expect(
            (
                await post(rookie.token, `/market/projects/${projectId}/bids`, {
                    milestones: outline,
                    deviationReason: "Priced for this test scenario only.",
                    amountMinor: 1000,
                    weeks: 2,
                })
            ).status,
        ).toBe(412);
    });
});

describe("change requests and disputes by the parties (P10 J-09)", () => {
    it("lets only the two parties raise, decide, dispute and answer", async () => {
        const { client, agency, projectId } = await scenario();
        const stranger = await person("client", "Stranger");
        const bid = await post(agency.token, `/market/projects/${projectId}/bids`, {
            milestones: outline,
            deviationReason: "Priced for this test scenario only.",
            amountMinor: 10_000_000,
            weeks: 3,
        });
        await post(client.token, `/market/bids/${bid.body.data.id}/hire`);
        await post(agency.token, `/market/projects/${projectId}/plan`, {
            milestones: [{ scope: "Everything", amountMinor: 10_000_000 }],
        });
        await post(client.token, `/market/projects/${projectId}/plan/accept`);
        const [m] = (await get(client.token, `/market/projects/${projectId}`)).body.data
            .milestones as { id: string }[];

        const change = {
            request: "Add an export to CSV on the dashboard",
            costMinor: 500_000,
            weeks: 1,
        };
        expect(
            (await post(stranger.token, `/market/projects/${projectId}/change-requests`, change))
                .status,
        ).toBe(404);
        const raised = await post(
            client.token,
            `/market/projects/${projectId}/change-requests`,
            change,
        );
        expect(raised.status).toBe(200);
        const crId = raised.body.data.id as string;
        expect(
            (await post(client.token, `/market/change-requests/${crId}/decide`, { approve: true }))
                .status,
        ).toBe(404);
        expect(
            (
                await post(stranger.token, `/market/change-requests/${crId}/decide`, {
                    approve: true,
                })
            ).status,
        ).toBe(404);
        expect(
            (await post(agency.token, `/market/change-requests/${crId}/decide`, { approve: true }))
                .status,
        ).toBe(200);
        expect((await ProjectModel.findById(projectId))?.scopeVersion).toBe(2);
        // The side that has to decide is told when a change is raised; the raiser hears the answer.
        for (let tick = 0; tick < 3; tick += 1) await driveOutbox();
        expect(
            await UserNotificationModel.countDocuments({
                userId: agency._id,
                kind: "delivery.change_raised",
            }),
        ).toBe(1);
        expect(
            await UserNotificationModel.countDocuments({
                userId: client._id,
                kind: "delivery.change_decided",
            }),
        ).toBe(1);

        const listed = await get(client.token, `/market/projects/${projectId}/changes`);
        expect(listed.status).toBe(200);
        expect(listed.body.data.changes).toEqual([
            expect.objectContaining({
                id: crId,
                status: "approved",
                mine: true,
                costMinor: 500_000,
            }),
        ]);
        const theirs = await get(agency.token, `/market/projects/${projectId}/changes`);
        expect(theirs.body.data.changes[0]).toMatchObject({ mine: false });
        expect((await get(stranger.token, `/market/projects/${projectId}/changes`)).status).toBe(
            404,
        );
        expect((await get(stranger.token, `/market/projects/${projectId}/disputes`)).status).toBe(
            404,
        );

        await withTransaction((s2) =>
            moneyService.recordFunding(
                { milestoneId: m!.id, partnerRef: `PR-${++seq}`, via: "bKash" },
                s2,
            ),
        );
        await post(agency.token, `/market/milestones/${m?.id}/submit`, {
            note: "Everything is delivered",
        });
        const dispute = {
            title: "Not what we agreed",
            statement: "The export and the dashboard are missing from the delivery.",
        };
        expect(
            (await post(stranger.token, `/market/milestones/${m?.id}/dispute`, dispute)).status,
        ).toBe(404);
        const opened = await post(client.token, `/market/milestones/${m?.id}/dispute`, dispute);
        expect(opened.status).toBe(200);
        expect((await post(client.token, `/market/milestones/${m?.id}/approve`)).status).toBe(409);
        expect(
            (
                await post(agency.token, `/market/disputes/${opened.body.data.id}/answer`, {
                    text: "We delivered everything in scope.",
                })
            ).status,
        ).toBe(409);
        const seen = await get(client.token, `/market/projects/${projectId}/disputes`);
        expect(seen.body.data.disputes).toEqual([
            expect.objectContaining({
                id: opened.body.data.id,
                status: "open",
                openedByMe: true,
                question: null,
                outcome: null,
            }),
        ]);
        await DisputeModel.updateOne(
            { _id: opened.body.data.id },
            {
                $set: {
                    status: "info",
                    ask: {
                        who: "agency",
                        text: "Please share the delivery log.",
                        at: new Date(),
                        byId: new Types.ObjectId(),
                    },
                },
            },
        );
        const asked = await get(agency.token, `/market/projects/${projectId}/disputes`);
        expect(asked.body.data.disputes[0]).toMatchObject({
            openedByMe: false,
            question: "Please share the delivery log.",
        });
        const notAsked = await get(client.token, `/market/projects/${projectId}/disputes`);
        expect(notAsked.body.data.disputes[0].question).toBeNull();
        await DisputeModel.updateOne(
            { _id: opened.body.data.id },
            { $set: { status: "open", ask: null } },
        );
        expect(
            (
                await post(stranger.token, `/market/disputes/${opened.body.data.id}/answer`, {
                    text: "I would like to say something.",
                })
            ).status,
        ).toBe(404);
    });
});

/** Hires the agency on a one-milestone project, funds it and has the client approve it, so the agency is owed money. */
const earn = async (amountMinor: number) => {
    const { client, agency, projectId } = await scenario();
    const bid = await post(agency.token, `/market/projects/${projectId}/bids`, {
        milestones: outline,
        deviationReason: "Priced for this test scenario only.",
        amountMinor,
        weeks: 4,
    });
    const bidId = bid.body.data.id as string;
    await post(client.token, `/market/bids/${bidId}/hire`);
    await post(agency.token, `/market/projects/${projectId}/plan`, {
        milestones: [{ scope: "Everything", amountMinor }],
    });
    await post(client.token, `/market/projects/${projectId}/plan/accept`);
    const detail = await get(client.token, `/market/projects/${projectId}`);
    const milestoneId = detail.body.data.milestones[0].id as string;
    await withTransaction((tx) =>
        moneyService.recordFunding({ milestoneId, partnerRef: `PR-${++seq}`, via: "bKash" }, tx),
    );
    await post(agency.token, `/market/milestones/${milestoneId}/submit`, {
        note: "Delivered in full",
    });
    await post(client.token, `/market/milestones/${milestoneId}/approve`);
    return { client, agency, projectId };
};

describe("lists page with a cursor (N-DATA-01b)", () => {
    it("walks a client's projects two at a time without repeats, and refuses a bad cursor", async () => {
        const client = await person("client", "Many Projects Co");
        for (let n = 1; n <= 5; n += 1) {
            await post(client.token, "/market/projects", {
                title: `Project number ${n}`,
                scope: [],
                budgetMinor: 1000,
            });
        }
        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
            const res: {
                status: number;
                body: { data: { projects: { id: string }[]; next: string | null } };
            } = await get(
                client.token,
                `/market/projects?limit=2${cursor ? `&cursor=${cursor}` : ""}`,
            );
            expect(res.status).toBe(200);
            seen.push(...res.body.data.projects.map((p) => p.id));
            cursor = res.body.data.next;
            pages += 1;
        } while (cursor && pages < 10);
        expect(pages).toBe(3);
        expect(new Set(seen).size).toBe(5);
        expect((await get(client.token, "/market/projects?cursor=not-a-cursor")).status).toBe(400);
        expect((await get(client.token, "/market/projects?limit=500")).status).toBe(400);
    });
});

describe("agency wallet and withdrawals", () => {
    it("shows what the agency is owed, refuses too little or too much, and reserves what is asked", async () => {
        const { agency, client } = await earn(5_000_000);
        const wallet = await get(agency.token, "/market/wallet");
        expect(wallet.status).toBe(200);
        expect(wallet.body.data).toMatchObject({ agencyName: "Studio One", minimumMinor: 100_000 });
        const available = wallet.body.data.availableMinor as number;
        expect(available).toBeGreaterThan(0);

        const ask = (amountMinor: number) =>
            post(agency.token, "/market/withdrawals", {
                amountMinor,
                method: "bKash",
                accountName: "Studio One",
            });
        expect((await ask(50_000)).status).toBe(409);
        expect((await ask(available + 1)).status).toBe(409);
        expect((await get(client.token, "/market/wallet")).status).toBe(403);
        expect(
            (
                await post(agency.token, "/market/withdrawals", {
                    amountMinor: 200_000,
                    method: "Cash",
                    accountName: "x y",
                })
            ).status,
        ).toBe(400);
        const ok = await ask(200_000);
        expect(ok.status).toBe(200);
        const after = await get(agency.token, "/market/wallet");
        expect(after.body.data.availableMinor).toBe(available - 200_000);
        expect(after.body.data.payouts[0]).toMatchObject({
            amountMinor: 200_000,
            status: "review",
            method: "bKash",
        });

        // An admin raising the minimum applies at once.
        await withTransaction((tx) =>
            moneySettingsService.save(
                { id: new Types.ObjectId().toString() } as never,
                { version: 0, minimumPayoutMinor: 300_000 },
                tx,
            ),
        );
        expect((await ask(250_000)).status).toBe(409);
        expect((await get(agency.token, "/market/wallet")).body.data.minimumMinor).toBe(300_000);
    });
});

describe("agency sponsorship", () => {
    it("lets a verified agency apply once, in known categories, with affiliation disclosed", async () => {
        await LibraryFeatureModel.create({
            key: "login",
            name: "Login",
            category: "Accounts",
            subcategory: "Auth",
            hours: { optimistic: 1, mostLikely: 2, pessimistic: 3 },
        });
        const agency = await person("agency", "Sponsored Co");
        const before = await get(agency.token, "/market/sponsorship");
        expect(before.body.data).toMatchObject({
            canApply: false,
            campaign: null,
            categories: ["Accounts"],
        });
        await verify(agency, "Sponsored Co");
        const apply = (body: object) => post(agency.token, "/market/sponsorship", body);
        expect(
            (await apply({ categories: ["Nope"], affiliated: false, affiliationDisclosed: false }))
                .status,
        ).toBe(400);
        expect(
            (
                await apply({
                    categories: ["Accounts"],
                    affiliated: true,
                    affiliationDisclosed: false,
                })
            ).status,
        ).toBe(400);
        expect(
            (
                await apply({
                    categories: ["Accounts"],
                    affiliated: false,
                    affiliationDisclosed: false,
                })
            ).status,
        ).toBe(200);
        expect(
            (
                await apply({
                    categories: ["Accounts"],
                    affiliated: false,
                    affiliationDisclosed: false,
                })
            ).status,
        ).toBe(409);
        const after = await get(agency.token, "/market/sponsorship");
        expect(after.body.data.campaign).toMatchObject({
            status: "pending",
            categories: ["Accounts"],
        });
        expect(after.body.data.canApply).toBe(false);
    });

    it("refuses an unverified agency with 412", async () => {
        const agency = await person("agency", "Unverified Co");
        const res = await post(agency.token, "/market/sponsorship", {
            categories: ["Accounts"],
            affiliated: false,
            affiliationDisclosed: false,
        });
        expect(res.status).toBe(412);
    });
});

describe("messages between a client and a bidding agency", () => {
    it("keeps strangers out, filters contact details until the hire, counts unread and pages", async () => {
        const { client, agency, projectId } = await scenario();
        const bid = await post(agency.token, `/market/projects/${projectId}/bids`, {
            milestones: outline,
            deviationReason: "Priced for this test scenario only.",
            amountMinor: 5_000_000,
            weeks: 4,
        });
        const bidId = bid.body.data.id as string;
        const stranger = await person("agency", "Not Bidding");
        await verify(stranger, "Not Bidding");

        const path = `/market/projects/${projectId}/messages`;
        expect((await post(stranger.token, path, { text: "Hello there" })).status).toBe(404);
        expect((await get(stranger.token, `/market/projects/${projectId}/threads`)).status).toBe(
            404,
        );
        expect((await post(client.token, path, { text: "Hi, can you start soon?" })).status).toBe(
            404,
        ); // client must name an agency
        const toAgency = (text: string) => post(client.token, path, { agencyId: agency.id, text });
        expect((await toAgency("Hi, can you start soon?")).status).toBe(200);
        expect((await toAgency("Call me on 01711223344 please")).status).toBe(400);

        expect((await get(agency.token, "/market/messages/unread")).body.data.unread).toBe(1);
        expect((await get(client.token, "/market/messages/unread")).body.data.unread).toBe(0);
        const threads = await get(agency.token, `/market/projects/${projectId}/threads`);
        expect(threads.body.data.threads[0]).toMatchObject({
            unread: 1,
            lastText: "Hi, can you start soon?",
        });
        expect((await post(agency.token, `${path}/read`, {})).status).toBe(200);
        expect((await get(agency.token, "/market/messages/unread")).body.data.unread).toBe(0);
        expect((await post(agency.token, path, { text: "Yes, next Monday works." })).status).toBe(
            200,
        );
        expect((await get(client.token, "/market/messages/unread")).body.data.unread).toBe(1);

        // The worker takes at most 20 due rows per tick and this suite shares one database, so drain
        // the queue (previous cases leave notices behind) before asserting on a single notice.
        for (let tick = 0; tick < 3; tick += 1) await driveOutbox();
        expect(
            await UserNotificationModel.countDocuments({ userId: agency._id, kind: "message" }),
        ).toBe(1);

        // After the hire, contact details may be shared.
        await post(client.token, `/market/bids/${bidId}/hire`);
        expect((await toAgency("Call me on 01711223344 please")).status).toBe(200);

        for (let n = 0; n < 5; n += 1) await toAgency(`Follow up number ${n}`);
        const first = await get(client.token, `${path}?agencyId=${agency.id}&limit=3`);
        expect(first.body.data.messages).toHaveLength(3);
        expect(first.body.data.messages[0].text).toBe("Follow up number 4");
        expect(first.body.data.messages[0].mine).toBe(true);
        const second = await get(
            client.token,
            `${path}?agencyId=${agency.id}&limit=3&cursor=${first.body.data.next}`,
        );
        expect(second.body.data.messages).toHaveLength(3);
        const clientInbox = await get(client.token, "/market/inbox");
        expect(clientInbox.body.data.threads[0]).toMatchObject({
            project: "Build a client portal",
            counterpart: "Studio One",
            agencyId: agency.id,
        });
        const agencyInbox = await get(agency.token, "/market/inbox?limit=1");
        expect(agencyInbox.body.data.threads).toHaveLength(1);
        // Hired now, so the client's name is shown (it stays "The client" until a connection or hire).
        expect(agencyInbox.body.data.threads[0].counterpart).toBe("Client Co");
        expect(agencyInbox.body.data.next).toBeNull();
        expect((await get(stranger.token, "/market/inbox")).body.data.threads).toEqual([]);
        // A word from an older message finds the conversation, not only the newest line.
        const older = await get(agency.token, "/market/inbox?q=Monday");
        expect(older.body.data.threads.map((t: { projectId: string }) => t.projectId)).toContain(
            projectId,
        );
        expect(
            (await get(agency.token, "/market/inbox?q=nothingmatches")).body.data.threads,
        ).toEqual([]);
        expect(await MessageModel.countDocuments({ projectId })).toBe(8);
        expect(
            (await get(client.token, `${path}?agencyId=${agency.id}&cursor=garbage`)).status,
        ).toBe(400);
    });
});

const ledgerOk = async () => {
    const { ledgerService } = await import("@modules/money/services/ledger.service.js");
    return ledgerService.integrity();
};
