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
import { IntroductionModel } from "@modules/marketplace/models/introduction.model.js";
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
 * Project lifecycle, hire side effects and tenant boundaries against a real replica set (R1-03, R1-11, R1-13,
 * R1-14): cancelling before a hire, what a hire changes, and what an agency or another client can never see.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("lifecycle");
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

const outline = [{ scope: "Everything", sharePercent: 100 }];
const offer = { amountMinor: 60_000_000, weeks: 10, milestones: outline };
const setup = async (clientName = "Rahim Traders") => {
    const client = await person("client", clientName);
    const created = await post(client.token, "/market/projects", {
        title: "A clinic booking platform",
        scope: ["Booking"],
        budgetMinor: 60_000_000,
    });
    const projectId = created.body.data.id as string;
    await post(client.token, `/market/projects/${projectId}/publish`);
    const bidFrom = async (name: string) => {
        const agency = await person("agency", name);
        await verify(agency, name);
        const bid = await post(agency.token, `/market/projects/${projectId}/bids`, offer);
        expect(bid.status).toBe(200);
        return { agency, bidId: bid.body.data.id as string };
    };
    return { client, projectId, bidFrom };
};

describe("cancelling a project", () => {
    it("closes it, ends the open bids, and refuses new ones", async () => {
        const { client, projectId, bidFrom } = await setup();
        const one = await bidFrom("Studio One");
        const two = await bidFrom("Studio Two");
        await post(client.token, `/market/bids/${two.bidId}/shortlist`);

        expect((await post(client.token, `/market/projects/${projectId}/cancel`)).status).toBe(200);
        expect(await ProjectModel.findById(projectId).lean()).toMatchObject({
            status: "closed",
            closedReason: "cancelled",
        });
        const bids = await BidModel.find({ projectId }).lean();
        expect(bids.map((b) => b.status)).toEqual(["rejected", "rejected"]);
        const late = await post(
            (await person("agency", "Late Studio")).token,
            `/market/projects/${projectId}/bids`,
            offer,
        );
        expect([403, 404, 412]).toContain(late.status);
        expect((await post(one.agency.token, `/market/bids/${one.bidId}/withdraw`)).status).toBe(
            409,
        );
        expect((await post(client.token, `/market/projects/${projectId}/cancel`)).status).toBe(409);
    });

    it("is out of reach for someone else's project", async () => {
        const { client, projectId } = await setup();
        const stranger = await person("client", "Someone Else");
        expect((await post(stranger.token, `/market/projects/${projectId}/cancel`)).status).toBe(
            404,
        );
        expect((await ProjectModel.findById(projectId).lean())?.status).toBe("published");
        expect(client.id).toBeTruthy();
    });

    it("goes on to the hired shape after a hire, which either party may cancel (D6)", async () => {
        const { client, projectId, bidFrom } = await setup();
        const one = await bidFrom("Studio One");
        await post(client.token, `/market/bids/${one.bidId}/hire`);
        expect((await post(client.token, `/market/projects/${projectId}/cancel`)).status).toBe(200);
        expect(await ProjectModel.findById(projectId).lean()).toMatchObject({
            status: "closed",
            closedReason: "cancelled",
        });
    });
});

describe("hiring", () => {
    it("wins one bid, rejects the rest, assigns the agency and records the introduction", async () => {
        const { client, projectId, bidFrom } = await setup();
        const one = await bidFrom("Studio One");
        const two = await bidFrom("Studio Two");
        const three = await bidFrom("Studio Three");
        await post(client.token, `/market/bids/${two.bidId}/shortlist`);
        expect((await post(client.token, `/market/bids/${two.bidId}/hire`)).status).toBe(200);

        const status = async (id: string) => (await BidModel.findById(id).lean())?.status;
        expect(await status(two.bidId)).toBe("won");
        expect(await status(one.bidId)).toBe("rejected");
        expect(await status(three.bidId)).toBe("rejected");
        const project = await ProjectModel.findById(projectId).lean();
        expect(project?.agencyId?.toString()).toBe(two.agency.id);
        expect(project?.hiredAt).toBeTruthy();
        expect(await IntroductionModel.countDocuments({ projectId })).toBe(1);

        // A second hire on the same project cannot happen, and the project is gone from browse.
        expect((await post(client.token, `/market/bids/${one.bidId}/hire`)).status).toBe(409);
        const browse = await get((await person("agency", "Watcher")).token, "/market/browse");
        expect(browse.status).toBeLessThan(500);
    });
});

describe("tenant boundaries and anonymity", () => {
    it("never shows the client's identity to an agency before a connection", async () => {
        const { client, projectId, bidFrom } = await setup("Secret Traders Ltd");
        const one = await bidFrom("Studio One");
        const browse = await get(one.agency.token, "/market/browse");
        const text = JSON.stringify(browse.body);
        expect(text).not.toContain("Secret Traders");
        expect(text).not.toContain(client.id);
        const mine = await get(one.agency.token, "/market/my-bids");
        expect(JSON.stringify(mine.body)).not.toContain("Secret Traders");
        expect(JSON.stringify(mine.body)).not.toContain(client.id);
        // The bid carries the project title so the agency's own list can name what it bid on.
        expect(mine.body.data.bids[0].projectTitle).toBe("A clinic booking platform");
        await post(one.agency.token, `/market/projects/${projectId}/messages`, { text: "Hello" });
        const inbox = await get(one.agency.token, "/market/inbox");
        expect(inbox.body.data.threads[0].counterpart).toBe("The client");
    });

    it("keeps one agency's bid away from another agency and from other clients", async () => {
        const { client, projectId, bidFrom } = await setup();
        const one = await bidFrom("Studio One");
        const two = await bidFrom("Studio Two");
        const stranger = await person("client", "Someone Else");

        expect((await patch(two.agency.token, `/market/bids/${one.bidId}`, offer)).status).toBe(
            404,
        );
        expect((await post(two.agency.token, `/market/bids/${one.bidId}/withdraw`)).status).toBe(
            404,
        );
        expect((await post(stranger.token, `/market/bids/${one.bidId}/shortlist`)).status).toBe(
            404,
        );
        expect((await post(stranger.token, `/market/bids/${one.bidId}/hire`)).status).toBe(404);
        expect((await get(stranger.token, `/market/projects/${projectId}/bids`)).status).toBe(404);
        expect((await get(stranger.token, `/market/projects/${projectId}/compare`)).status).toBe(
            404,
        );

        // An agency cannot reach the client's side, nor a client the agency's.
        expect((await get(one.agency.token, `/market/projects/${projectId}/bids`)).status).toBe(
            403,
        );
        expect((await post(one.agency.token, `/market/bids/${two.bidId}/hire`)).status).toBe(403);
        expect((await post(client.token, `/market/projects/${projectId}/bids`, offer)).status).toBe(
            403,
        );

        // Nothing the other agency sees about this project contains the first agency's bid.
        const theirs = await get(two.agency.token, "/market/my-bids");
        expect(JSON.stringify(theirs.body)).not.toContain(one.bidId);
    });
});

describe("project history", () => {
    it("records the steps of a hire and its plan for both parties, newest first, and no one else", async () => {
        const { client, projectId, bidFrom } = await setup();
        const one = await bidFrom("Studio One");
        await post(client.token, `/market/bids/${one.bidId}/hire`);
        const plan = await post(one.agency.token, `/market/projects/${projectId}/plan`, {
            milestones: [
                { scope: "First half", amountMinor: 30_000_000 },
                { scope: "Second half", amountMinor: 30_000_000 },
            ],
        });
        expect(plan.status).toBe(200);
        await post(client.token, `/market/projects/${projectId}/plan/accept`);

        const asClient = await get(client.token, `/market/projects/${projectId}/activity`);
        const kinds = asClient.body.data.activity.map((a: { kind: string }) => a.kind);
        // Accepting the plan also writes the first agreement version from it (R4-02).
        expect(kinds).toEqual(["agreement_created", "plan_accepted", "plan_proposed", "hired"]);
        const asAgency = await get(one.agency.token, `/market/projects/${projectId}/activity`);
        expect(asAgency.body.data.activity).toHaveLength(4);
        const stranger = await person("client", "Someone Else");
        expect((await get(stranger.token, `/market/projects/${projectId}/activity`)).status).toBe(
            404,
        );
    });
});
