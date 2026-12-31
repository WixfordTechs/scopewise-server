import type { Express } from "express";
import type { Types } from "mongoose";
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
import { FlagModel } from "@modules/marketplace/models/flag.model.js";
import { ContactAttemptModel } from "@modules/marketplace/models/contact-attempt.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { FeeVersionModel } from "@modules/money/models/fee-version.model.js";
import { MoneyLockModel } from "@modules/money/models/money-lock.model.js";
import { RefundModel } from "@modules/money/models/refund.model.js";
import { feeService } from "@modules/money/services/fee.service.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Bid rules against a real replica set (R1; owner answers D1-D4): the price window and its reason, the validity
 * window, the milestone outline, revising and withdrawing, history, and the shortlist cap.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("bidrules");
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
const patch = (t: string, path: string, body: object = {}) =>
    request(app).patch(`${prefix}${path}`).set(headers(t)).send(body);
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
const offer = (over: object = {}) => ({
    amountMinor: 50_000_000,
    weeks: 8,
    milestones: outline,
    ...over,
});
const bidPath = (projectId: string) => `/market/projects/${projectId}/bids`;
const newAgency = async (name: string) => {
    const agency = await person("agency", name);
    await verify(agency, name);
    return agency;
};

describe("the milestone outline and the validity window", () => {
    it("needs 1 to 8 milestones that add up to exactly 100% and a validity of 7 to 30 days", async () => {
        const { agency, projectId } = await scenario();
        const bad = (body: object) => post(agency.token, bidPath(projectId), offer(body));
        expect((await bad({ milestones: [{ scope: "All of it", sharePercent: 90 }] })).status).toBe(
            400,
        );
        expect(
            (
                await bad({
                    milestones: Array.from({ length: 9 }, (_, i) => ({
                        scope: `Part ${i + 1}`,
                        sharePercent: i === 0 ? 12 : 11,
                    })),
                })
            ).status,
        ).toBe(400);
        expect((await bad({ milestones: [] })).status).toBe(400);
        expect((await bad({ validDays: 6 })).status).toBe(400);
        expect((await bad({ validDays: 31 })).status).toBe(400);
        expect((await bad({ validDays: 7 })).status).toBe(200);
    });

    it("defaults the validity to 14 days and stores it on the bid", async () => {
        const { agency, client, projectId } = await scenario();
        const placed = await post(agency.token, bidPath(projectId), offer());
        expect(placed.status).toBe(200);
        const listed = await get(client.token, bidPath(projectId));
        const bid = listed.body.data.bids[0];
        const days = (new Date(bid.validUntil).getTime() - Date.now()) / 86_400_000;
        expect(days).toBeGreaterThan(13.9);
        expect(days).toBeLessThan(14.1);
        expect(bid).toMatchObject({
            expired: false,
            version: 1,
            revisionCount: 0,
            milestones: outline,
        });
    });
});

describe("the price window (D1)", () => {
    it("asks for a reason beyond 30% of the budget but never refuses the bid", async () => {
        const { agency, client, projectId } = await scenario();
        const noReason = await post(
            agency.token,
            bidPath(projectId),
            offer({ amountMinor: 100_000_000 }),
        );
        expect(noReason.status).toBe(400);
        expect(JSON.stringify(noReason.body)).toContain("deviationReason");

        const withReason = await post(
            agency.token,
            bidPath(projectId),
            offer({
                amountMinor: 100_000_000,
                deviationReason: "The scope needs a second team for the integrations.",
            }),
        );
        expect(withReason.status).toBe(200);
        const bid = (await get(client.token, bidPath(projectId))).body.data.bids[0];
        expect(bid.deviationBps).toBe(6667);
        expect(bid.deviationReason).toContain("second team");
    });

    it("keeps no reason when the price is inside the window", async () => {
        const { agency, client, projectId } = await scenario();
        const placed = await post(
            agency.token,
            bidPath(projectId),
            offer({
                amountMinor: 54_000_000,
                deviationReason: "Not needed here, so it is dropped.",
            }),
        );
        expect(placed.status).toBe(200);
        const bid = (await get(client.token, bidPath(projectId))).body.data.bids[0];
        expect(bid.deviationBps).toBe(-1000);
        expect(bid.deviationReason).toBeNull();
    });

    it("refuses a reason that carries contact details", async () => {
        const { agency, projectId } = await scenario();
        const res = await post(
            agency.token,
            bidPath(projectId),
            offer({
                amountMinor: 100_000_000,
                deviationReason: "Call me on 01712345678 to talk it over.",
            }),
        );
        expect(res.status).toBe(400);
    });
});

describe("expiry", () => {
    it("stops an expired bid being shortlisted or hired, hides it from the count, and a revision revives it", async () => {
        const { agency, client, projectId } = await scenario();
        const bidId = (await post(agency.token, bidPath(projectId), offer())).body.data
            .id as string;
        await BidModel.updateOne(
            { _id: bidId },
            { $set: { validUntil: new Date(Date.now() - 1000) } },
        );

        const listed = (await get(client.token, bidPath(projectId))).body.data.bids[0];
        expect(listed.expired).toBe(true);
        const project = await get(client.token, "/market/projects");
        expect(
            project.body.data.projects.find((p: { id: string }) => p.id === projectId).bidCount,
        ).toBe(0);

        expect((await post(client.token, `/market/bids/${bidId}/shortlist`)).status).toBe(409);
        expect((await post(client.token, `/market/bids/${bidId}/hire`)).status).toBe(409);

        expect((await patch(agency.token, `/market/bids/${bidId}`, offer())).status).toBe(200);
        const revived = (await get(client.token, bidPath(projectId))).body.data.bids[0];
        expect(revived.expired).toBe(false);
        expect((await post(client.token, `/market/bids/${bidId}/hire`)).status).toBe(200);
    });
});

describe("revising and withdrawing (D3)", () => {
    it("keeps the earlier offer, numbers the versions, and tells the client only when the bid was shortlisted", async () => {
        const { agency, client, projectId } = await scenario();
        const bidId = (await post(agency.token, bidPath(projectId), offer())).body.data
            .id as string;

        const first = await patch(
            agency.token,
            `/market/bids/${bidId}`,
            offer({ amountMinor: 48_000_000, weeks: 9 }),
        );
        expect(first.status).toBe(200);
        expect(
            await OutboxModel.countDocuments({ dedupeKey: `marketplace:notice:bid:${bidId}:v2` }),
        ).toBe(0);

        expect((await post(client.token, `/market/bids/${bidId}/shortlist`)).status).toBe(200);
        const second = await patch(
            agency.token,
            `/market/bids/${bidId}`,
            offer({ amountMinor: 47_000_000 }),
        );
        expect(second.status).toBe(200);
        expect(
            await OutboxModel.countDocuments({ dedupeKey: `marketplace:notice:bid:${bidId}:v3` }),
        ).toBe(1);

        const row = await BidModel.findById(bidId).lean();
        expect(row).toMatchObject({ version: 3, amountMinor: 47_000_000 });
        expect(row?.revisions.map((r) => [r.version, r.amountMinor])).toEqual([
            [1, 50_000_000],
            [2, 48_000_000],
        ]);
        const audited = await AuditEventModel.find({ targetId: bidId }).lean();
        expect(audited.map((e) => e.event).sort()).toEqual(
            ["market.bid_placed", "market.bid_revised", "market.bid_revised"].sort(),
        );
    });

    it("lets another agency revise nothing, and refuses a revision after the hire", async () => {
        const { agency, client, projectId } = await scenario();
        const other = await newAgency("Other Studio");
        const bidId = (await post(agency.token, bidPath(projectId), offer())).body.data
            .id as string;
        expect((await patch(other.token, `/market/bids/${bidId}`, offer())).status).toBe(404);
        expect((await post(client.token, `/market/bids/${bidId}/hire`)).status).toBe(200);
        expect((await patch(agency.token, `/market/bids/${bidId}`, offer())).status).toBe(409);
    });

    it("allows withdrawing a submitted or a shortlisted bid, never a hired one", async () => {
        const { agency, client, projectId } = await scenario();
        const second = await newAgency("Second Studio");
        const a = (await post(agency.token, bidPath(projectId), offer())).body.data.id as string;
        const b = (await post(second.token, bidPath(projectId), offer())).body.data.id as string;
        expect((await post(agency.token, `/market/bids/${a}/withdraw`)).status).toBe(200);
        expect((await post(client.token, `/market/bids/${b}/shortlist`)).status).toBe(200);
        expect((await post(second.token, `/market/bids/${b}/withdraw`)).status).toBe(200);
        // Each withdrawal tells the client once, so a shortlist that lost a bid is not a silent change.
        expect(
            await OutboxModel.countDocuments({
                type: "marketplace.notice",
                "payload.kind": "market.bid_withdrawn",
                "payload.userId": client.id,
            }),
        ).toBe(2);
        const again = await post(agency.token, bidPath(projectId), offer());
        expect(again.status).toBe(200);
        const c = again.body.data.id as string;
        expect((await post(client.token, `/market/bids/${c}/hire`)).status).toBe(200);
        expect((await post(agency.token, `/market/bids/${c}/withdraw`)).status).toBe(409);
    });
});

describe("the shortlist cap (M11-T05)", () => {
    it("holds at three, and a rejection frees a place", async () => {
        const { client, projectId } = await scenario();
        const ids: string[] = [];
        for (let i = 0; i < 4; i += 1) {
            const agency = await newAgency(`Cap Studio ${i}`);
            ids.push(
                (await post(agency.token, bidPath(projectId), offer())).body.data.id as string,
            );
        }
        for (const id of ids.slice(0, 3)) {
            expect((await post(client.token, `/market/bids/${id}/shortlist`)).status).toBe(200);
        }
        const fourth = await post(client.token, `/market/bids/${ids[3]}/shortlist`);
        expect(fourth.status).toBe(409);
        expect(JSON.stringify(fourth.body)).toContain("at most 3");
        expect((await post(client.token, `/market/bids/${ids[0]}/reject`)).status).toBe(200);
        expect((await post(client.token, `/market/bids/${ids[3]}/shortlist`)).status).toBe(200);
    });
});

describe("the contact filter counts and flags (D8)", () => {
    it("flags an agency on the third refused attempt, red from the sixth, and keeps the text out", async () => {
        const { agency, projectId } = await scenario();
        const withPhone = () =>
            post(
                agency.token,
                bidPath(projectId),
                offer({ note: "Call me on 01712345678 please" }),
            );

        // A missing price reason is a different refusal and is not counted.
        await post(agency.token, bidPath(projectId), offer({ amountMinor: 100_000_000 }));

        for (let i = 1; i <= 2; i += 1) expect((await withPhone()).status).toBe(400);
        expect(await FlagModel.countDocuments({ agencyId: agency._id, kind: "contact" })).toBe(0);

        expect((await withPhone()).status).toBe(400);
        const flags = await FlagModel.find({ agencyId: agency._id, kind: "contact" }).lean();
        expect(flags).toHaveLength(1);
        expect(flags[0]).toMatchObject({ severity: "amber", status: "open", location: "Bid" });
        expect(JSON.stringify(flags[0])).not.toContain("01712345678");

        for (let i = 4; i <= 6; i += 1) expect((await withPhone()).status).toBe(400);
        const after = await FlagModel.find({ agencyId: agency._id, kind: "contact" })
            .sort({ createdAt: 1 })
            .lean();
        expect(after.map((f) => f.severity)).toEqual(["amber", "red"]);
        expect((await ContactAttemptModel.findOne({ agencyId: agency._id }).lean())?.count).toBe(6);
    });

    it("counts a refused message from an agency before the hire, but not one from the client", async () => {
        const { agency, client, projectId } = await scenario();
        await post(agency.token, bidPath(projectId), offer());
        const send = (token: string, agencyId?: string) =>
            post(token, `/market/projects/${projectId}/messages`, {
                text: "Write to me at someone@example.com",
                ...(agencyId && { agencyId }),
            });
        expect((await send(agency.token)).status).toBe(400);
        expect((await send(client.token, agency.id)).status).toBe(400);
        expect((await ContactAttemptModel.findOne({ agencyId: agency._id }).lean())?.count).toBe(1);
    });
});
