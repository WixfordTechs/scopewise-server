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
import { FundModel } from "@modules/money/models/fund.model.js";
import { InvoiceModel } from "@modules/money/models/invoice.model.js";
import { InvoiceSequenceModel } from "@modules/money/models/invoice-sequence.model.js";
import { moneyService } from "@modules/money/services/money.service.js";
import { feeService } from "@modules/money/services/fee.service.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Milestone delivery rules (R4-03, D5, D6): every submission is kept, a milestone allows two revisions in its whole
 * life, and a due week is shown but never enforced.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("milestone-rules");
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
    "x-user-client-ip": `10.11.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`,
    authorization: `Bearer ${token}`,
    ...(withKey
        ? { "idempotency-key": `9c3d4e5f-6666-4555-a666-${String(++seq).padStart(12, "0")}` }
        : {}),
});
const person = async (role: "client" | "agency", name: string) => {
    const user = await UserModel.create({
        email: `mr${++seq}@example.com`,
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
    await AgencyProfileModel.create({ userId: agency._id, agencyName: name, slug: `m-${++seq}` });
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

type MilestoneRow = {
    id: string;
    number: number;
    state: string;
    dueWeek: number | null;
    revisionCount: number;
    revisionsLeft: number;
    deliverables: {
        number: number;
        note: string;
        links: string[];
        submittedAt: string;
        reviewNote: string | null;
    }[];
};

/** A hired project with an accepted plan and its first milestone funded, ready to submit. */
const delivered = async () => {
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
    expect(
        (
            await post(agency.token, `/market/projects/${projectId}/plan`, {
                milestones: [
                    { scope: "Booking flow", amountMinor: 30_000_000, dueWeek: 4 },
                    { scope: "Admin console", amountMinor: 30_000_000, dueWeek: 9 },
                ],
            })
        ).status,
    ).toBe(200);
    await post(client.token, `/market/projects/${projectId}/plan/accept`);
    const rows = await get(client.token, `/market/projects/${projectId}`);
    const [m1, m2] = rows.body.data.milestones as MilestoneRow[];
    await withTransaction((s) =>
        moneyService.recordFunding(
            { milestoneId: m1!.id, partnerRef: `PR-${++seq}`, via: "bKash" },
            s,
        ),
    );
    return { client, agency, projectId, m1: m1!, m2: m2! };
};
const rowOf = async (t: string, projectId: string, number: number) => {
    const res = await get(t, `/market/projects/${projectId}`);
    const rows = res.body.data.milestones as MilestoneRow[];
    return rows.find((m) => m.number === number)!;
};

describe("milestone deliverable rules", () => {
    it("keeps every submission numbered, with its links and the note each one was answered with", async () => {
        const { client, agency, projectId, m1 } = await delivered();
        expect(
            (
                await post(agency.token, `/market/milestones/${m1.id}/submit`, {
                    note: "Booking flow is ready to look at",
                    links: ["https://example.com/preview", "https://example.com/notes"],
                })
            ).status,
        ).toBe(200);
        let row = await rowOf(client.token, projectId, 1);
        expect(row.deliverables).toHaveLength(1);
        expect(row.deliverables[0]).toMatchObject({
            number: 1,
            note: "Booking flow is ready to look at",
            links: ["https://example.com/preview", "https://example.com/notes"],
            reviewNote: null,
        });

        expect(
            (
                await post(client.token, `/market/milestones/${m1.id}/changes`, {
                    note: "The confirmation screen is missing",
                })
            ).status,
        ).toBe(200);
        expect(
            (
                await post(agency.token, `/market/milestones/${m1.id}/submit`, {
                    note: "Confirmation screen added",
                })
            ).status,
        ).toBe(200);
        row = await rowOf(client.token, projectId, 1);
        // The earlier round is still there, with the note it was answered with.
        expect(row.deliverables.map((d) => d.number)).toEqual([1, 2]);
        expect(row.deliverables[0]?.reviewNote).toBe("The confirmation screen is missing");
        expect(row.deliverables[1]?.reviewNote).toBeNull();
        expect(row.revisionCount).toBe(1);
        expect(row.revisionsLeft).toBe(1);
    });

    it("allows two revisions in the milestone's whole life and points at a change request after that", async () => {
        const { client, agency, projectId, m1 } = await delivered();
        const sendBack = (note: string) =>
            post(client.token, `/market/milestones/${m1.id}/changes`, { note });
        const submit = (note: string) =>
            post(agency.token, `/market/milestones/${m1.id}/submit`, { note });

        await submit("First attempt here");
        expect((await sendBack("First round of changes")).status).toBe(200);
        await submit("Second attempt here");
        expect((await sendBack("Second round of changes")).status).toBe(200);
        await submit("Third attempt here");

        const third = await sendBack("A third round of changes");
        expect(third.status).toBe(409);
        expect(JSON.stringify(third.body)).toMatch(/change request/i);
        const row = await rowOf(client.token, projectId, 1);
        expect(row.revisionCount).toBe(2);
        expect(row.revisionsLeft).toBe(0);
        expect(row.state).toBe("submitted");
        // Counting is per milestone, so the second milestone still has both revisions.
        expect((await rowOf(client.token, projectId, 2)).revisionsLeft).toBe(2);
    });

    it("takes a due week while the milestone has not started, and never blocks anything with it", async () => {
        const { client, agency, projectId, m1, m2 } = await delivered();
        expect(m1.dueWeek).toBe(4);
        expect((await rowOf(client.token, projectId, 1)).dueWeek).toBe(4);

        expect(
            (await patch(agency.token, `/market/milestones/${m2.id}/due`, { dueWeek: 12 })).status,
        ).toBe(200);
        expect((await rowOf(client.token, projectId, 2)).dueWeek).toBe(12);
        // The client does not set the schedule, and a milestone that started keeps its week.
        expect(
            (await patch(client.token, `/market/milestones/${m2.id}/due`, { dueWeek: 3 })).status,
        ).toBe(403);
        expect(
            (await patch(agency.token, `/market/milestones/${m1.id}/due`, { dueWeek: 2 })).status,
        ).toBe(409);

        // A due week in the past blocks nothing: the submission still goes through.
        await patch(agency.token, `/market/milestones/${m2.id}/due`, { dueWeek: 1 });
        const submitted = await post(agency.token, `/market/milestones/${m1.id}/submit`, {
            note: "Later than planned but ready",
        });
        expect(submitted.status).toBe(200);
        expect((await MilestoneModel.findById(m1.id).lean())?.dueWeek).toBe(4);
    });

    it("refuses a link that is not https and a sixth link", async () => {
        const { agency, m1 } = await delivered();
        const insecure = await post(agency.token, `/market/milestones/${m1.id}/submit`, {
            note: "A submission with a bad link",
            links: ["http://example.com/preview"],
        });
        expect(insecure.status).toBe(400);
        const six = await post(agency.token, `/market/milestones/${m1.id}/submit`, {
            note: "A submission with too many links",
            links: Array.from({ length: 6 }, (_, i) => `https://example.com/${i}`),
        });
        expect(six.status).toBe(400);
    });
});
