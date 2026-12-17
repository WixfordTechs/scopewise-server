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
 * Connection approval against a real replica set (R1-10, N-PROF-01, D8): only a shortlisted bid can be connected,
 * the introduction is recorded once and kept through the hire, contact details unlock for that agency only, and the
 * agency learns the client's name only after the approval.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("connect");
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

const outline = [{ scope: "Everything", sharePercent: 100 }];
const offer = { amountMinor: 60_000_000, weeks: 10, milestones: outline };
const setup = async () => {
    const client = await person("client", "Rahim Traders");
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
const phone = "Call me on 01712345678 please";

describe("connection approval", () => {
    it("needs a shortlisted bid", async () => {
        const { client, bidFrom } = await setup();
        const { bidId } = await bidFrom("Studio One");
        expect((await post(client.token, `/market/bids/${bidId}/connect`)).status).toBe(409);
    });

    it("unlocks contact details for that agency only, and shows the client's name", async () => {
        const { client, projectId, bidFrom } = await setup();
        const one = await bidFrom("Studio One");
        const two = await bidFrom("Studio Two");
        await post(client.token, `/market/bids/${one.bidId}/shortlist`);
        await post(client.token, `/market/bids/${two.bidId}/shortlist`);

        const blocked = await post(one.agency.token, `/market/projects/${projectId}/messages`, {
            text: phone,
        });
        expect(blocked.status).toBe(400);

        expect((await post(client.token, `/market/bids/${one.bidId}/connect`)).status).toBe(200);
        const compared = await get(client.token, `/market/projects/${projectId}/compare`);
        const flags = Object.fromEntries(
            compared.body.data.bids.map((b: { agency: string; connected: boolean }) => [
                b.agency,
                b.connected,
            ]),
        );
        expect(flags).toEqual({ "Studio One": true, "Studio Two": false });

        const allowed = await post(one.agency.token, `/market/projects/${projectId}/messages`, {
            text: phone,
        });
        expect(allowed.status).toBe(200);
        const stillBlocked = await post(
            two.agency.token,
            `/market/projects/${projectId}/messages`,
            {
                text: phone,
            },
        );
        expect(stillBlocked.status).toBe(400);

        const seenByOne = await get(one.agency.token, "/market/inbox");
        expect(seenByOne.body.data.threads[0].counterpart).toBe("Rahim Traders");
        await post(two.agency.token, `/market/projects/${projectId}/messages`, {
            text: "Hello there",
        });
        const seenByTwo = await get(two.agency.token, "/market/inbox");
        expect(seenByTwo.body.data.threads[0].counterpart).toBe("The client");
    });

    it("records the introduction once and keeps it through the hire", async () => {
        const { client, projectId, bidFrom } = await setup();
        const one = await bidFrom("Studio One");
        await post(client.token, `/market/bids/${one.bidId}/shortlist`);
        await post(client.token, `/market/bids/${one.bidId}/connect`);
        await post(client.token, `/market/bids/${one.bidId}/connect`, {});
        expect(await IntroductionModel.countDocuments({ projectId })).toBe(1);

        await post(one.agency.token, `/market/bids/${one.bidId}`, offer).catch(() => undefined);
        expect((await post(client.token, `/market/bids/${one.bidId}/hire`)).status).toBe(200);
        const rows = await IntroductionModel.find({ projectId }).lean();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            via: "connection",
            fee: "not_charged",
            offer: { amountMinor: 60_000_000, weeks: 10, version: 1 },
        });
    });

    it("records a hire without a connection as a hire introduction, and refuses another client's bid", async () => {
        const { client, projectId, bidFrom } = await setup();
        const one = await bidFrom("Studio One");
        const stranger = await person("client", "Someone Else");
        expect((await post(stranger.token, `/market/bids/${one.bidId}/connect`)).status).toBe(404);
        expect((await post(client.token, `/market/bids/${one.bidId}/hire`)).status).toBe(200);
        expect((await IntroductionModel.find({ projectId }).lean())[0]?.via).toBe("hire");
    });
});
