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
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { EstimateSnapshotModel } from "@modules/estimate/models/estimate-snapshot.model.js";
import { ReviewModel } from "@modules/review/models/review.model.js";
import { ScopePackModel } from "@modules/scope/models/scope-pack.model.js";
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
 * Publishing a project against a real replica set (R1, M10-T03): a project made from a brief needs that brief's
 * locked Scope Pack, takes its scope from the pack when none was typed, and records which pack version was published.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("publish");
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

const draftBriefOf = async (owner: { _id: Types.ObjectId }) =>
    BriefModel.create({
        userId: owner._id,
        text: "We need a clinic booking platform with reminders and payments.",
        language: "en",
        status: "draft",
        wordCount: 10,
        charCount: 60,
        version: 1,
        purgeAfter: new Date(Date.now() + 86_400_000),
        submittedAt: null,
    });
const briefOf = async (owner: { _id: Types.ObjectId }) =>
    BriefModel.create({
        userId: owner._id,
        text: "We need a clinic booking platform with reminders and payments.",
        language: "en",
        status: "submitted",
        wordCount: 10,
        charCount: 60,
        submittedAt: new Date(),
    });
const lockPack = (briefId: Types.ObjectId, number = 1) =>
    ScopePackModel.create({
        briefId,
        number,
        status: "locked",
        answers: {},
        items: [
            {
                itemId: "i1",
                featureKey: "base",
                name: "Accounts and admin panel",
                status: "confirmed",
                questionId: "q1",
                mvp: true,
            },
            {
                itemId: "i2",
                featureKey: "pay",
                name: "Online payments",
                status: "assumed",
                questionId: "q2",
                mvp: false,
            },
            {
                itemId: "i3",
                featureKey: "mobile",
                name: "iOS and Android apps",
                status: "excluded",
                questionId: "q3",
                mvp: false,
            },
        ],
        features: [],
        openQuestions: [],
        checksum: `sum-${number}`,
        lockedAt: new Date(),
    });
const draftFrom = async (client: { token: string }, body: object) => {
    const created = await post(client.token, "/market/projects", {
        title: "A clinic booking platform",
        budgetMinor: 60_000_000,
        ...body,
    });
    expect(created.status).toBe(200);
    return created.body.data.id as string;
};

describe("publishing a project made from a brief", () => {
    it("refuses a brief that is not yours with a plain 404", async () => {
        const owner = await person("client", "Owner");
        const other = await person("client", "Other");
        const brief = await briefOf(owner);
        const res = await post(other.token, "/market/projects", {
            title: "Stolen brief project",
            budgetMinor: 1000,
            briefId: brief.id,
        });
        expect(res.status).toBe(404);
    });

    it("needs the Scope Pack to be confirmed first", async () => {
        const client = await person("client", "Client Co");
        const brief = await briefOf(client);
        const id = await draftFrom(client, { briefId: brief.id, scope: ["Booking"] });
        const res = await post(client.token, `/market/projects/${id}/publish`);
        expect(res.status).toBe(400);
        expect(JSON.stringify(res.body)).toContain("briefId");
        expect((await ProjectModel.findById(id).lean())?.status).toBe("draft");
    });

    it("takes the scope from the confirmed pack when none was typed, leaves out excluded items, and records the version", async () => {
        const client = await person("client", "Client Co");
        const brief = await briefOf(client);
        await lockPack(brief._id, 2);
        const id = await draftFrom(client, { briefId: brief.id });
        expect((await post(client.token, `/market/projects/${id}/publish`)).status).toBe(200);
        const row = await ProjectModel.findById(id).lean();
        expect(row).toMatchObject({ status: "published", scopePackNumber: 2 });
        expect(row?.scope).toEqual(["Accounts and admin panel", "Online payments"]);

        const mine = await get(client.token, "/market/projects");
        const view = mine.body.data.projects.find((p: { id: string }) => p.id === id);
        expect(view).toMatchObject({ briefId: brief.id, scopePackNumber: 2 });
    });

    it("keeps the scope the client typed, and does not show the brief id to an agency", async () => {
        const client = await person("client", "Client Co");
        const agency = await person("agency", "Studio");
        await verify(agency, "Studio");
        const brief = await briefOf(client);
        await lockPack(brief._id);
        const id = await draftFrom(client, { briefId: brief.id, scope: ["My own line"] });
        expect((await post(client.token, `/market/projects/${id}/publish`)).status).toBe(200);
        expect((await ProjectModel.findById(id).lean())?.scope).toEqual(["My own line"]);
        const seen = (await get(agency.token, "/market/browse")).body.data.projects.find(
            (p: { id: string }) => p.id === id,
        );
        expect(seen.briefId).toBeNull();
    });

    it("marks a draft source brief submitted on publish and audits it once", async () => {
        const client = await person("client", "Client Co");
        const brief = await draftBriefOf(client);
        await lockPack(brief._id);
        const id = await draftFrom(client, { briefId: brief.id, scope: ["Booking"] });

        expect((await post(client.token, `/market/projects/${id}/publish`)).status).toBe(200);
        const updated = await BriefModel.findById(brief._id).lean();
        expect(updated).toMatchObject({
            status: "submitted",
            version: 2,
            purgeAfter: null,
        });
        expect(updated?.submittedAt).not.toBeNull();
        const events = await AuditEventModel.find({
            event: "brief.submitted",
            "metadata.briefId": brief.id,
        }).lean();
        expect(events).toHaveLength(1);
        expect(events[0]?.metadata).toMatchObject({ briefId: brief.id, version: 2 });

        // A second publish attempt fails before touching the brief or writing another submit audit.
        expect((await post(client.token, `/market/projects/${id}/publish`)).status).toBe(409);
        expect(
            await AuditEventModel.countDocuments({
                event: "brief.submitted",
                "metadata.briefId": brief.id,
            }),
        ).toBe(1);
    });

    it("leaves a draft brief as a draft when publishing is refused", async () => {
        const client = await person("client", "Client Co");
        const brief = await draftBriefOf(client);
        const id = await draftFrom(client, { briefId: brief.id, scope: ["Booking"] });

        expect((await post(client.token, `/market/projects/${id}/publish`)).status).toBe(400);
        const unchanged = await BriefModel.findById(brief._id).lean();
        expect(unchanged).toMatchObject({ status: "draft", version: 1 });
        expect(unchanged?.purgeAfter).not.toBeNull();
        expect(
            await AuditEventModel.countDocuments({
                event: "brief.submitted",
                "metadata.briefId": brief.id,
            }),
        ).toBe(0);
    });

    it("still publishes a project typed by hand without a brief", async () => {
        const client = await person("client", "Client Co");
        const id = await draftFrom(client, { scope: ["Login"] });
        expect((await post(client.token, `/market/projects/${id}/publish`)).status).toBe(200);
    });

    it("waits for an analyst when the estimate needed one, then publishes once approved", async () => {
        const client = await person("client", "Client Co");
        const brief = await briefOf(client);
        await lockPack(brief._id);
        const snapshotId = new Types.ObjectId();
        await EstimateSnapshotModel.collection.insertOne({
            _id: snapshotId,
            briefId: brief._id,
            number: 1,
            status: "current",
            confidence: { score: 60, level: "med", gate: "analyst", reason: "test" },
        });
        const id = await draftFrom(client, { briefId: brief.id, scope: ["Booking"] });
        const held = await post(client.token, `/market/projects/${id}/publish`);
        expect(held.status).toBe(412);
        expect(JSON.stringify(held.body)).toContain("analyst");

        await ReviewModel.collection.insertOne({
            reference: "R-1234",
            status: "approved",
            snapshotRef: snapshotId,
            briefRef: brief._id,
        });
        expect((await post(client.token, `/market/projects/${id}/publish`)).status).toBe(200);
    });
});
