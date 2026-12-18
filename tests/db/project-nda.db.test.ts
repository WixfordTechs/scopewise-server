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
import { LegalPageModel } from "@modules/settings/models/legal-page.model.js";
import { NdaAcceptanceModel } from "@modules/marketplace/models/nda-acceptance.model.js";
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
 * The project NDA against a real replica set (R1-07, X-MKT-02): once an NDA is published an agency must accept it for
 * a project before bidding; the acceptance records version, time and user, and a second accept changes nothing.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("nda");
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
const publishNda = (version = 1) =>
    LegalPageModel.findOneAndUpdate(
        { page: "nda" },
        {
            $set: { publishedVersion: version },
            $push: {
                history: {
                    version,
                    publishedAt: new Date(),
                    publishedBy: new Types.ObjectId(),
                    en: "DEMO NDA",
                    bn: "DEMO NDA",
                    note: "test",
                },
            },
        },
        { upsert: true },
    );
const published = async () => {
    const client = await person("client", "Client Co");
    const created = await post(client.token, "/market/projects", {
        title: "A clinic booking platform",
        scope: ["Booking"],
        budgetMinor: 60_000_000,
    });
    const id = created.body.data.id as string;
    await post(client.token, `/market/projects/${id}/publish`);
    return id;
};

describe("project NDA", () => {
    it("does not gate bidding while no NDA is published", async () => {
        const id = await published();
        const agency = await person("agency", "Studio");
        await verify(agency, "Studio");
        const view = (await get(agency.token, "/market/browse")).body.data.projects.find(
            (p: { id: string }) => p.id === id,
        );
        expect(view.nda).toEqual({ required: false, version: null, accepted: false });
        expect((await post(agency.token, `/market/projects/${id}/bids`, offer)).status).toBe(200);
        expect((await post(agency.token, `/market/projects/${id}/nda`)).status).toBe(409);
    });

    it("needs the NDA accepted before a bid once one is published, and records the acceptance once", async () => {
        const id = await published();
        await publishNda(3);
        const agency = await person("agency", "Studio");
        await verify(agency, "Studio");
        const before = (await get(agency.token, "/market/browse")).body.data.projects.find(
            (p: { id: string }) => p.id === id,
        );
        expect(before.nda).toEqual({ required: true, version: 3, accepted: false });

        const refused = await post(agency.token, `/market/projects/${id}/bids`, offer);
        expect(refused.status).toBe(412);

        const accepted = await post(agency.token, `/market/projects/${id}/nda`);
        expect(accepted.status).toBe(200);
        expect(accepted.body.data.version).toBe(3);
        await publishNda(4);
        const again = await post(agency.token, `/market/projects/${id}/nda`);
        expect(again.body.data.version).toBe(3);
        expect(await NdaAcceptanceModel.countDocuments({})).toBe(1);

        const after = (await get(agency.token, "/market/browse")).body.data.projects.find(
            (p: { id: string }) => p.id === id,
        );
        expect(after.nda.accepted).toBe(true);
        expect((await post(agency.token, `/market/projects/${id}/bids`, offer)).status).toBe(200);
    });

    it("is for agencies only, and the client sees no NDA block", async () => {
        const id = await published();
        await publishNda();
        const client = await person("client", "Another Client");
        expect((await post(client.token, `/market/projects/${id}/nda`)).status).toBe(403);
    });
});
