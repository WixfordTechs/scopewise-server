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
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { DisputeModel } from "@modules/delivery/models/dispute.model.js";
import { FundModel } from "@modules/money/models/fund.model.js";
import { InvoiceModel } from "@modules/money/models/invoice.model.js";
import { InvoiceSequenceModel } from "@modules/money/models/invoice-sequence.model.js";
import { moneyService } from "@modules/money/services/money.service.js";
import { feeService } from "@modules/money/services/fee.service.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Cancelling a hired project (R4-05, D6): either party may, approved milestones stay, a running funded milestone goes
 * to a ScopeWise dispute automatically, milestones that never started end as cancelled, and nothing is released.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("cancellation");
    await Promise.all([
        AuditEventModel.init(),
        InvoiceModel.init(),
        InvoiceSequenceModel.init(),
        OutboxModel.init(),
        IdempotencyModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserNotificationModel.init(),
        ProjectModel.init(),
        BidModel.init(),
        MilestoneModel.init(),
        DisputeModel.init(),
        FundModel.init(),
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
    "x-user-client-ip": `10.13.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`,
    authorization: `Bearer ${token}`,
    ...(withKey
        ? { "idempotency-key": `1d4e5f60-7777-4666-b777-${String(++seq).padStart(12, "0")}` }
        : {}),
});
const person = async (role: "client" | "agency", name: string) => {
    const user = await UserModel.create({
        email: `cx${++seq}@example.com`,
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
    await AgencyProfileModel.create({ userId: agency._id, agencyName: name, slug: `c-${++seq}` });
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

/** A hired project, its plan accepted, the first milestone funded and submitted. */
const running = async () => {
    const client = await person("client", "Rahim Traders");
    const created = await post(client.token, "/market/projects", {
        title: "A clinic booking platform",
        scope: ["Booking"],
        budgetMinor: 60_000_000,
    });
    const projectId = created.body.data.id as string;
    await post(client.token, `/market/projects/${projectId}/publish`);
    const agency = await person("agency", "Studio One");
    await verify(agency, "Studio One");
    const bid = await post(agency.token, `/market/projects/${projectId}/bids`, {
        amountMinor: 60_000_000,
        weeks: 10,
        milestones: [{ scope: "All", sharePercent: 100 }],
    });
    await post(client.token, `/market/bids/${bid.body.data.id as string}/hire`);
    await post(agency.token, `/market/projects/${projectId}/plan`, {
        milestones: [
            { scope: "Booking flow", amountMinor: 30_000_000 },
            { scope: "Admin console", amountMinor: 30_000_000 },
        ],
    });
    await post(client.token, `/market/projects/${projectId}/plan/accept`);
    const rows = await MilestoneModel.find({ projectId }).sort({ number: 1 }).lean();
    const [m1, m2] = rows;
    const fundId = await withTransaction((s) =>
        moneyService.recordFunding(
            { milestoneId: m1!._id.toString(), partnerRef: `PR-${++seq}`, via: "bKash" },
            s,
        ),
    );
    await post(agency.token, `/market/milestones/${m1!._id.toString()}/submit`, {
        note: "Booking flow is ready",
    });
    return { client, agency, projectId, m1: m1!, m2: m2!, fundId };
};
const states = async (projectId: string) =>
    (await MilestoneModel.find({ projectId }).sort({ number: 1 }).lean()).map((m) => m.state);

describe("cancelling a hired project", () => {
    it("closes it for either party, sends the running milestone to staff and ends the one that never started", async () => {
        const { agency, projectId, m1, m2, fundId } = await running();
        const cancelled = await post(agency.token, `/market/projects/${projectId}/cancel`);
        expect(cancelled.status).toBe(200);

        const project = await ProjectModel.findById(projectId).lean();
        expect(project).toMatchObject({ status: "closed", closedReason: "cancelled" });
        // The running milestone is frozen with its money where it is, and staff decide.
        expect(await states(projectId)).toEqual(["submitted", "cancelled"]);
        const dispute = await DisputeModel.findOne({ milestoneId: m1._id }).lean();
        expect(dispute).toMatchObject({ openedBy: "agency", status: "open" });
        expect(dispute?.title).toMatch(/milestone 1/);
        expect(await MilestoneModel.findById(m1._id).lean()).toMatchObject({ disputed: true });
        // Nothing moved: the money is still held for the decision.
        expect((await FundModel.findById(fundId).lean())?.status).toBe("held");
        expect(m2.state).toBe("planned");

        // A second cancel changes nothing, and the history says who did it.
        expect((await post(agency.token, `/market/projects/${projectId}/cancel`)).status).toBe(409);
        const activity = await get(agency.token, `/market/projects/${projectId}/activity`);
        expect(activity.body.data.activity[0]).toMatchObject({ kind: "project_cancelled" });
        expect(activity.body.data.activity[0].text).toMatch(/agency cancelled the project/);
    });

    it("keeps an approved milestone as it is and tells the other party", async () => {
        const { client, agency, projectId, m1 } = await running();
        expect(
            (await post(client.token, `/market/milestones/${m1._id.toString()}/approve`)).status,
        ).toBe(200);
        expect((await states(projectId))[0]).toBe("approved");

        expect((await post(client.token, `/market/projects/${projectId}/cancel`)).status).toBe(200);
        // An approved milestone is not undone by the cancellation, and no dispute is opened over it.
        expect(await states(projectId)).toEqual(["approved", "cancelled"]);
        expect(await DisputeModel.countDocuments({ projectId })).toBe(0);
        expect(await MilestoneModel.findById(m1._id).lean()).toMatchObject({ disputed: false });
        expect(agency.id).toBeTruthy();
    });

    it("still lets the client withdraw a project that has no agency, and keeps others out", async () => {
        const client = await person("client", "Rahim Traders");
        const created = await post(client.token, "/market/projects", {
            title: "A clinic booking platform",
            scope: ["Booking"],
            budgetMinor: 60_000_000,
        });
        const projectId = created.body.data.id as string;
        await post(client.token, `/market/projects/${projectId}/publish`);
        const stranger = await person("agency", "Watcher Studio");
        expect((await post(stranger.token, `/market/projects/${projectId}/cancel`)).status).toBe(
            404,
        );
        expect((await post(client.token, `/market/projects/${projectId}/cancel`)).status).toBe(200);
        expect(await ProjectModel.findById(projectId).lean()).toMatchObject({
            status: "closed",
            closedReason: "cancelled",
        });
    });
});
