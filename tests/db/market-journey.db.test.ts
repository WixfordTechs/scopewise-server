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
import { MoneyLockModel } from "@modules/money/models/money-lock.model.js";
import { RefundModel } from "@modules/money/models/refund.model.js";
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

describe("marketplace journey (P10)", () => {
    it("runs project → bid → hire → plan → fund → submit → approve → next → closed", async () => {
        const { client, agency, projectId } = await scenario();

        const browse = await get(agency.token, "/market/browse");
        expect(browse.status).toBe(200);
        const seen = browse.body.data.projects.find((p: { id: string }) => p.id === projectId);
        expect(seen).toMatchObject({ role: "agency", hired: false });
        expect(JSON.stringify(seen)).not.toContain(client.id);

        const bid = await post(agency.token, `/market/projects/${projectId}/bids`, {
            amountMinor: 50_000_000,
            weeks: 8,
            note: "We can start next week",
        });
        expect(bid.status).toBe(200);
        const bidId = bid.body.data.id as string;
        expect(
            (
                await post(agency.token, `/market/projects/${projectId}/bids`, {
                    amountMinor: 1,
                    weeks: 1,
                })
            ).status,
        ).toBe(409);

        const bids = await get(client.token, `/market/projects/${projectId}/bids`);
        expect(bids.body.data.bids[0]).toMatchObject({ agency: "Studio One", status: "submitted" });
        expect((await post(client.token, `/market/bids/${bidId}/shortlist`)).status).toBe(200);
        expect((await post(agency.token, `/market/bids/${bidId}/withdraw`)).status).toBe(409);
        expect((await post(client.token, `/market/bids/${bidId}/hire`)).status).toBe(200);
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
        await driveOutbox();
        expect(
            await UserNotificationModel.countDocuments({
                userId: agency._id,
                kind: "market.hired",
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
                    amountMinor: 1,
                    weeks: 1,
                })
            ).status,
        ).toBe(403);
        expect((await get(client.token, "/market/projects/not-an-id")).status).toBe(404);

        const bid = await post(otherAgency.token, `/market/projects/${projectId}/bids`, {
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
            amountMinor: 1000,
            weeks: 2,
            note: "mail me at a@b.com",
        });
        expect(bad.status).toBe(400);
        expect(
            (
                await post(rookie.token, `/market/projects/${projectId}/bids`, {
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

const ledgerOk = async () => {
    const { ledgerService } = await import("@modules/money/services/ledger.service.js");
    return ledgerService.integrity();
};
